#!/usr/bin/env python3
"""Bulk-import arXiv metadata of one subject group (default: math) through OAI-PMH, for papers older
than the API backfill. arXiv asks for bulk harvesting to go through OAI-PMH, not the search API.

    python3 pipeline/fetch_oai.py sets --grep math   # optional: show the set names arXiv offers
    python3 pipeline/fetch_oai.py harvest            # every record of set `math` -> oai_raw/math.jsonl (hours)
    python3 pipeline/fetch_oai.py check              # compare with the API backfill on the overlap, report coverage
    python3 pipeline/fetch_oai.py import             # papers older than the backfill -> backfill_data/arxiv_*.csv

then embed them (the command is printed by `import`):
    python3 pipeline/backfill.py --skip-fetch --start <first day> --end <day before the backfill> --encoder sciembed

Every step can be interrupted and run again. Rows get the same columns and the same text cleaning as
fetch_arxiv.py, so their vectors are comparable with the daily ones:
    id         arXiv id + latest version (as the API returns it), e.g. 0704.0001v2, math/0501001v1
    published  submission time of v1, updated: of the latest version
    announced  listing date computed from the v1 submission time with fetch_arxiv's cutoff rule
"""
import argparse
import csv
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path

from fetch_arxiv import DELAY, NY, clean, cutoff, save

OAI = "https://oaipmh.arxiv.org/oai"
NS = {"o": "http://www.openarchives.org/OAI/2.0/", "r": "http://arxiv.org/OAI/arXivRaw/"}
VERSION = re.compile(r"v\d+$")
DOCS_PER_S = 14.5  # sciembed on the GTX 1050 Ti, for the time estimate only

csv.field_size_limit(sys.maxsize)


# ---------------------------------------------------------------- OAI requests

def oai_get(base_url: str, params: dict) -> ET.Element:
    """One OAI-PMH request. Honours 503/429 Retry-After (arXiv's flow control) and retries network errors."""
    url = f"{base_url}?{urllib.parse.urlencode(params)}"
    for attempt in range(10):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "arxivranger/1.0 (OAI-PMH bulk import)"})
            with urllib.request.urlopen(req, timeout=300) as r:
                return ET.fromstring(r.read())
        except urllib.error.HTTPError as e:
            if e.code in (429, 503):
                ra = e.headers.get("Retry-After") or ""
                wait = int(ra) if ra.isdigit() else 60
                print(f"  HTTP {e.code}: server asks to wait {wait}s", file=sys.stderr, flush=True)
                time.sleep(wait + 1)
                continue
            body = e.read()
            if body.lstrip().startswith(b"<"):  # OAI protocol errors may come with a 4xx status
                try:
                    return ET.fromstring(body)
                except ET.ParseError:
                    pass
            if e.code < 500:
                raise
            err = e
        except (urllib.error.URLError, TimeoutError, ConnectionError, ET.ParseError) as e:
            err = e
        wait = min(600, 15 * 2 ** attempt)
        print(f"  request failed ({err}); retry in {wait}s", file=sys.stderr, flush=True)
        time.sleep(wait)
    raise RuntimeError(f"giving up on {url}")


def oai_error(root: ET.Element) -> tuple[str, str] | None:
    e = root.find("o:error", NS)
    return None if e is None else (e.get("code") or "", (e.text or "").strip())


# ---------------------------------------------------------------- record -> row

def iso(t: datetime) -> str:
    return t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def listing_for(t: datetime) -> date:
    """Listing date of a submission made at time t: the first weekday D with t < cutoff(D) (fetch_arxiv's rule)."""
    d = t.astimezone(NY).date()
    while not (d.weekday() < 5 and t < cutoff(d)):
        d += timedelta(days=1)
    return d


def split_authors(s: str) -> list[str]:
    """'A. One (Univ X), B. Two and C. Three' -> ['A. One', 'B. Two', 'C. Three'] (display only)."""
    s = clean(s)
    while (t := re.sub(r"\([^()]*\)", "", s)) != s:  # drop affiliations, nested ones too
        s = t
    return [p for p in (clean(x) for x in re.split(r",|\band\b", s)) if p]


def is_deleted(rec: ET.Element) -> bool:
    header = rec.find("o:header", NS)
    return header is not None and header.get("status") == "deleted"


def parse_time(s: str) -> datetime:
    t = parsedate_to_datetime(s.strip())
    return t if t.tzinfo else t.replace(tzinfo=timezone.utc)


def parse_record(rec: ET.Element) -> dict | None:
    m = rec.find("o:metadata/r:arXivRaw", NS)
    if m is None or is_deleted(rec):
        return None
    versions = []
    for v in m.findall("r:version", NS):
        num, when = v.get("version") or "", v.findtext("r:date", namespaces=NS)
        if num[1:].isdigit() and when:
            try:
                versions.append((int(num[1:]), parse_time(when)))
            except (TypeError, ValueError):
                pass
    if not versions:
        return None
    versions.sort()
    (_, first), (last_n, last) = versions[0], versions[-1]
    pid = f"{(m.findtext('r:id', namespaces=NS) or '').strip()}v{last_n}"
    cats = (m.findtext("r:categories", namespaces=NS) or "").split()
    return {
        "id": pid,
        "title": clean(m.findtext("r:title", namespaces=NS)),
        "abstract": clean(m.findtext("r:abstract", namespaces=NS)),
        "link": f"http://arxiv.org/abs/{pid}",
        "pdf_link": f"https://arxiv.org/pdf/{pid}",
        "primary_category": cats[0] if cats else "",
        "categories": " ".join(cats),
        "subcategories": " ".join(sorted({c.split(".", 1)[1] for c in cats if "." in c})),
        "published": iso(first),
        "updated": iso(last),
        "authors": "; ".join(split_authors(m.findtext("r:authors", namespaces=NS) or "")),
        "announced": listing_for(first).isoformat(),
        # kept in the raw file only (save() ignores unknown columns)
        "doi": clean(m.findtext("r:doi", namespaces=NS)),
        "journal_ref": clean(m.findtext("r:journal-ref", namespaces=NS)),
    }


# ---------------------------------------------------------------- steps

def cmd_sets(a) -> None:
    token = None
    while True:
        root = oai_get(a.base_url, {"verb": "ListSets", "resumptionToken": token} if token else {"verb": "ListSets"})
        for s in root.iter(f"{{{NS['o']}}}set"):
            spec, name = s.findtext("o:setSpec", namespaces=NS), s.findtext("o:setName", namespaces=NS)
            if not a.grep or a.grep in (spec or ""):
                print(f"{spec:<28} {name}")
        tok = root.find(".//o:resumptionToken", NS)
        token = (tok.text or "").strip() if tok is not None else ""
        if not token:
            return
        time.sleep(DELAY)


def cmd_harvest(a) -> None:
    raw, state_path = a.raw, a.raw.with_suffix(".state.json")
    state = json.loads(state_path.read_text()) if state_path.exists() else {}
    if state.get("set", a.set) != a.set:
        sys.exit(f"{raw} belongs to set {state['set']!r}; pass another --raw")
    if state.get("done"):
        print(f"[oai] {raw} is complete ({state['records']} records). Delete {state_path} to harvest again.")
        return
    token, pages, records = state.get("token"), state.get("pages", 0), state.get("records", 0)
    print(f"[oai] set {a.set!r} -> {raw}" + (f" (resuming after page {pages})" if token else ""), flush=True)
    raw.parent.mkdir(parents=True, exist_ok=True)
    t0 = time.time()
    state = {"set": a.set, "token": token, "pages": pages, "records": records, "done": False}
    while True:
        params = {"verb": "ListRecords", "resumptionToken": token} if token else \
                 {"verb": "ListRecords", "metadataPrefix": "arXivRaw", "set": a.set}
        root = oai_get(a.base_url, params)
        if err := oai_error(root):
            if err[0] == "badResumptionToken" and token:  # tokens expire after about a day
                print("[oai] resumption token expired: starting the list again (duplicates are dropped later)",
                      flush=True)
                token = None
                continue
            if err[0] == "noRecordsMatch":
                break
            sys.exit(f"OAI error {err[0]}: {err[1]}  (see the set names with: fetch_oai.py sets --grep {a.set})")
        lr = root.find("o:ListRecords", NS)
        recs = lr.findall("o:record", NS) if lr is not None else []
        rows = [r for r in map(parse_record, recs) if r]
        deleted = sum(map(is_deleted, recs))
        if recs and not rows and deleted < len(recs):
            sys.exit("could not parse any record of this page; the format may have changed. First record:\n"
                     + ET.tostring(recs[0], encoding="unicode")[:3000])
        with raw.open("a", encoding="utf-8") as f:
            f.writelines(json.dumps(r, ensure_ascii=False) + "\n" for r in rows)
        tok = lr.find("o:resumptionToken", NS) if lr is not None else None
        token = (tok.text or "").strip() if tok is not None else ""
        pages, records = pages + 1, records + len(rows)
        state = {"set": a.set, "token": token or None, "pages": pages, "records": records, "done": not token}
        state_path.write_text(json.dumps(state) + "\n")
        newest = max((r["published"][:10] for r in rows), default="-")
        print(f"[oai] page {pages}: +{len(rows)} ({deleted} deleted, {len(recs) - len(rows) - deleted} unreadable), "
              f"{records} total, "
              f"newest on page {newest}, {(time.time() - t0) / 60:.0f} min", flush=True)
        if not token:
            break
        time.sleep(DELAY)
    state_path.write_text(json.dumps({**state, "done": True}) + "\n")
    print(f"[oai] harvest complete: {records} records in {raw}")


def base_id(pid: str) -> str:
    return VERSION.sub("", pid)


def load_raw(raw: Path) -> dict[str, dict]:
    """base id -> row; a later line for the same paper wins (re-harvested or newer version)."""
    out: dict[str, dict] = {}
    with raw.open(encoding="utf-8") as f:
        for line in f:
            if line.strip():
                try:
                    r = json.loads(line)
                except json.JSONDecodeError:  # a line cut off by a crash
                    continue
                out[base_id(r["id"])] = r
    return out


def load_existing(data_dir: Path, cols: tuple[str, ...], text_for: dict | None = None) -> dict[str, dict]:
    """base id -> chosen columns of every paper already in data_dir's CSVs (+ title/abstract for ids in text_for)."""
    out: dict[str, dict] = {}
    for path in sorted(data_dir.glob("arxiv_*.csv")):
        with path.open(newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                b = base_id(r["id"])
                out[b] = {c: r.get(c, "") for c in cols}
                if text_for is not None and b in text_for:
                    out[b].update(title=r["title"], abstract=r["abstract"])
    return out


def in_group(cats: str, group: str) -> bool:
    """Category list belongs to the subject group (math also owns math-ph, its alias math.MP)."""
    return any(c.split(".")[0] == group or (group == "math" and c == "math-ph") for c in cats.split())


def first_diff(x: str, y: str) -> str:
    i = next((k for k, (p, q) in enumerate(zip(x, y)) if p != q), min(len(x), len(y)))
    return f"at char {i}:\n      oai: …{x[max(0, i - 40):i + 40]!r}\n      api: …{y[max(0, i - 40):i + 40]!r}"


def cmd_check(a) -> None:
    raw = load_raw(a.raw)
    old = load_existing(a.data_dir, ("announced", "published", "categories", "primary_category"), text_for=raw)
    if not old:
        sys.exit(f"no arxiv_*.csv in {a.data_dir}")
    print(f"{len(raw)} papers in {a.raw}, {len(old)} in {a.data_dir}")

    both = [b for b in raw if b in old]
    stats = {k: sum(raw[b][k] == old[b][k] for b in both) for k in ("title", "abstract", "announced", "published")}
    print(f"\noverlap: {len(both)} papers in both. Identical after cleaning (should be ~100%):")
    for k, n in stats.items():
        print(f"  {k:<10} {n}/{len(both)} ({n / max(len(both), 1):.2%})")
    shown = 0
    for b in both:
        for k in ("title", "abstract"):
            if raw[b][k] != old[b][k] and shown < 6:
                shown += 1
                print(f"  {k} differs for {b} {first_diff(raw[b][k], old[b][k])}")
    bad_ann = [b for b in both if raw[b]["announced"] != old[b]["announced"]][:5]
    for b in bad_ann:
        print(f"  announced differs for {b}: oai {raw[b]['announced']} (v1 {raw[b]['published']}), "
              f"api {old[b]['announced']} (published {old[b]['published']})")

    group = a.group or a.set.split(":")[0]
    mine = [b for b, r in old.items() if in_group(r["categories"], group)]
    prim = [b for b in mine if in_group(old[b]["primary_category"], group)]
    cross = [b for b in mine if not in_group(old[b]["primary_category"], group)]
    print(f"\ncoverage of {group!r} papers that the API backfill has:")
    print(f"  primary {group}: {sum(b in raw for b in prim)}/{len(prim)} are in the OAI set")
    print(f"  only cross-listed to {group}: {sum(b in raw for b in cross)}/{len(cross)} are in the OAI set")

    first = min(r["announced"] for r in old.values() if r["announced"])
    todo = sum(1 for b, r in raw.items() if b not in old and r["announced"] < first)
    gap = sum(1 for b, r in raw.items() if b not in old and r["announced"] >= first)
    print(f"\n`import` would add {todo} papers announced before {first} "
          f"(~{todo / DOCS_PER_S / 3600:.1f} h of embedding at {DOCS_PER_S} docs/s)")
    print(f"{gap} papers of the set fall into the backfill's range but are not in it (not imported)")


def cmd_import(a) -> None:
    raw = load_raw(a.raw)
    old = load_existing(a.data_dir, ("announced",))
    before = a.before or min((r["announced"] for r in old.values() if r["announced"]), default="9999")
    rows = [r for b, r in raw.items() if b not in old and r["announced"] < before]
    if not rows:
        print("nothing to import")
        return
    save(rows, a.data_dir)  # monthly CSVs, the same writer as the API path
    lo = min(r["announced"] for r in rows)
    hi = (date.fromisoformat(before) - timedelta(days=1)).isoformat() if before != "9999" else \
        max(r["announced"] for r in rows)
    print(f"\nimported {len(rows)} papers announced {lo} .. {hi} into {a.data_dir}. Embed them with:\n"
          f"  python3 pipeline/backfill.py --skip-fetch --start {lo} --end {hi} --encoder sciembed "
          f"--data-dir {a.data_dir} 2>&1 | tee -a backfill.log")


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--set", default="math", help="OAI set: a group (math), archive or category (math:math:AG)")
    p.add_argument("--raw", type=Path, help="harvested records, JSON lines (default: oai_raw/<set>.jsonl)")
    p.add_argument("--data-dir", type=Path, default=Path("backfill_data"))
    p.add_argument("--base-url", default=OAI, help=argparse.SUPPRESS)
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("sets", help="list OAI set names")
    s.add_argument("--grep", default="")
    sub.add_parser("harvest", help="download every record of --set (resumable)")
    c = sub.add_parser("check", help="compare with the API backfill and report coverage")
    c.add_argument("--group", help="subject group for the coverage check (default: first part of --set)")
    i = sub.add_parser("import", help="write papers older than the backfill into --data-dir")
    i.add_argument("--before", help="import papers announced before this date (default: first day in --data-dir)")
    a = p.parse_args()
    a.raw = a.raw or Path("oai_raw") / f"{a.set.replace(':', '_')}.jsonl"
    {"sets": cmd_sets, "harvest": cmd_harvest, "check": cmd_check, "import": cmd_import}[a.cmd](a)


if __name__ == "__main__":
    main()

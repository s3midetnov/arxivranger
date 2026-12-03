#!/usr/bin/env python3
"""Fetch arXiv papers of given announcement batch(es) and append them to monthly CSV files.

Batch = arXiv listing date (Mon-Fri). Listing D contains new submissions made between
14:00 ET of the previous listing's cutoff day and 14:00 ET of the weekday before D
(announced 20:00 ET that evening). Weekends have no batch and are skipped.
Replacements/cross-list-only announcements are not included (API filters by submit date).

Usage:
    python3 pipeline/fetch_arxiv.py                      # latest announced batch
    python3 pipeline/fetch_arxiv.py --date 2026-11-20    # batch with that listing date
    python3 pipeline/fetch_arxiv.py --start 2026-01-01 --end 2026-01-31   # backfill range

Storage: <out-dir>/arxiv_YYYY-MM.csv, keyed by arXiv id (idempotent: re-running a
day never duplicates; newer version of a paper overwrites the old row).
Stdlib only.
"""
import argparse
import csv
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

API = "https://export.arxiv.org/api/query"
NS = {
    "a": "http://www.w3.org/2005/Atom",
    "os": "http://a9.com/-/spec/opensearch/1.1/",
    "ax": "http://arxiv.org/schemas/atom",
}
PAGE_SIZE = 500
DELAY = 3.5  # arXiv asks for >=3s between requests
FIELDS = [
    "id", "title", "abstract", "link", "pdf_link",
    "primary_category", "categories", "subcategories",
    "published", "updated", "authors", "announced",
    "embedding",  # placeholder: JSON list of floats, filled by a later pipeline step
]


def http_get(url: str, retries: int = 6) -> bytes:
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "arxivranger/1.0"})
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.read()
        except (urllib.error.URLError, TimeoutError) as e:
            wait = 5 * 2 ** attempt
            print(f"  request failed ({e}); retry in {wait}s", file=sys.stderr)
            time.sleep(wait)
    raise RuntimeError(f"giving up on {url}")


def clean(s: str) -> str:
    return " ".join((s or "").split())


def parse_entry(e: ET.Element) -> dict:
    abs_url = e.findtext("a:id", namespaces=NS)
    pdf = next((l.get("href") for l in e.findall("a:link", NS) if l.get("title") == "pdf"), "")
    cats = [c.get("term") for c in e.findall("a:category", NS)]
    prim = e.find("ax:primary_category", NS)
    prim = prim.get("term") if prim is not None else (cats[0] if cats else "")
    # "subcategories": every category code e.g. cs.LG, stat.ML (archive.subject)
    return {
        "id": abs_url.rsplit("/abs/", 1)[-1],
        "title": clean(e.findtext("a:title", namespaces=NS)),
        "abstract": clean(e.findtext("a:summary", namespaces=NS)),
        "link": abs_url,
        "pdf_link": pdf,
        "primary_category": prim,
        "categories": " ".join(cats),
        "subcategories": " ".join(sorted({c.split(".", 1)[1] for c in cats if "." in c})),
        "published": e.findtext("a:published", namespaces=NS),
        "updated": e.findtext("a:updated", namespaces=NS),
        "authors": "; ".join(clean(a.findtext("a:name", namespaces=NS)) for a in e.findall("a:author", NS)),
    }


NY = ZoneInfo("America/New_York")


def prev_weekday(d: date) -> date:
    d -= timedelta(days=1)
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return d


def next_weekday(d: date) -> date:
    d += timedelta(days=1)
    while d.weekday() >= 5:
        d += timedelta(days=1)
    return d


def cutoff(listing: date) -> datetime:
    """Submission deadline (UTC) for listing date `listing`."""
    c = prev_weekday(listing)
    return datetime(c.year, c.month, c.day, 14, tzinfo=NY).astimezone(timezone.utc)


def latest_listing(now: datetime | None = None) -> date:
    """Most recent listing already announced (announcement = 20:00 ET evening before)."""
    now = now or datetime.now(timezone.utc)
    d = now.astimezone(NY).date() + timedelta(days=1)
    while True:
        if d.weekday() < 5:
            ann_day = d - timedelta(days=1)
            ann = datetime(ann_day.year, ann_day.month, ann_day.day, 20, tzinfo=NY)
            if ann <= now:
                return d
        d -= timedelta(days=1)


def fetch_day(day: date) -> list[dict]:
    lo, hi = cutoff(prev_weekday(day)), cutoff(day)
    fmt = "%Y%m%d%H%M"
    query = f"submittedDate:[{lo.strftime(fmt)} TO {(hi - timedelta(minutes=1)).strftime(fmt)}]"
    rows, start = [], 0
    while True:
        params = urllib.parse.urlencode({
            "search_query": query, "start": start, "max_results": PAGE_SIZE,
            "sortBy": "submittedDate", "sortOrder": "ascending",
        })
        root = ET.fromstring(http_get(f"{API}?{params}"))
        total = int(root.findtext("os:totalResults", namespaces=NS) or 0)
        entries = root.findall("a:entry", NS)
        # API returns a single error entry with no arXiv id on failures
        entries = [e for e in entries if "/abs/" in (e.findtext("a:id", namespaces=NS) or "")]
        rows += [{**parse_entry(e), "announced": day.isoformat()} for e in entries]
        start += PAGE_SIZE
        print(f"  {day}: {len(rows)}/{total}")
        if start >= total or not entries:
            break
        time.sleep(DELAY)
    return rows


def save(rows: list[dict], out_dir: Path) -> None:
    by_month: dict[str, list[dict]] = {}
    for r in rows:
        by_month.setdefault(r["published"][:7], []).append(r)
    out_dir.mkdir(parents=True, exist_ok=True)
    for month, new in by_month.items():
        path = out_dir / f"arxiv_{month}.csv"
        existing: dict[str, dict] = {}
        if path.exists():
            with path.open(newline="", encoding="utf-8") as f:
                existing = {r["id"]: r for r in csv.DictReader(f)}
        before = len(existing)
        for r in new:
            old = existing.get(r["id"])
            # keep an already computed embedding when a paper is re-fetched
            r["embedding"] = r.get("embedding") or (old or {}).get("embedding", "")
            existing[r["id"]] = r
        tmp = path.with_suffix(".tmp")
        with tmp.open("w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=FIELDS)
            w.writeheader()
            w.writerows(sorted(existing.values(), key=lambda r: r["published"]))
        tmp.replace(path)
        print(f"{path}: +{len(existing) - before} new, {len(existing)} total")


def write_app_json(rows: list[dict], path: Path, day: date) -> None:
    """Lightweight batch dump consumed by the app/ PWA (no embeddings)."""
    papers = [{
        "id": r["id"], "title": r["title"], "abstract": r["abstract"],
        "link": r["link"], "pdf_link": r["pdf_link"],
        "primary_category": r["primary_category"],
        "categories": r["categories"].split(),
        "published": r["published"], "authors": r["authors"],
    } for r in rows]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"announced": day.isoformat(), "papers": papers},
                               ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"{path}: {len(papers)} papers")


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--date", type=date.fromisoformat, help="listing date of one batch, YYYY-MM-DD")
    p.add_argument("--start", type=date.fromisoformat, help="range start, YYYY-MM-DD")
    p.add_argument("--end", type=date.fromisoformat, help="range end inclusive (default: start)")
    p.add_argument("--out-dir", type=Path, default=Path("data"))
    p.add_argument("--app-json", type=Path, help="also write the last fetched batch as JSON for the app")
    a = p.parse_args()

    if a.start:
        start, end = a.start, a.end or a.start
    elif a.date:
        start = end = a.date
    else:
        start = end = latest_listing()
    if end < start:
        p.error("--end before --start")

    day = start
    while day <= end:
        if day.weekday() < 5:
            rows = fetch_day(day)
            save(rows, a.out_dir)  # write per batch: backfill survives interruption
            if a.app_json:
                write_app_json(rows, a.app_json, day)
            time.sleep(DELAY)
        day += timedelta(days=1)


if __name__ == "__main__":
    main()

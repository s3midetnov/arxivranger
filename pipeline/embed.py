#!/usr/bin/env python3
"""Compute embeddings for every announcement batch that lacks them, per encoder.

    python3 pipeline/embed.py                          # default encoder, all missing batches
    python3 pipeline/embed.py --encoder sciembed,qwen3-0.6b
    python3 pipeline/embed.py --start 2026-12-01 --end 2026-12-05

Layout (append-only, one small file per batch -> cheap git history):
    <data-dir>/embeddings/<encoder>/meta.json
    <data-dir>/embeddings/<encoder>/<announced YYYY-MM-DD>.npz   ids (str[n]) + vectors (float16[n, dim])

Load a batch:  d = np.load(path); d["ids"], d["vectors"]
Idempotent and memory-light: only papers without a vector are encoded, and CSV text is read in blocks of
a few batches at a time, so it works on multi-year datasets and resumes after interruption.
"""
import argparse
import csv
import json
import os
import sys
import time
from datetime import date, timedelta
from pathlib import Path

import numpy as np

from encoders import DEFAULT, get_encoder

DOC_TEMPLATE = "{title}\n\n{abstract}"  # bump encoder name if you change this
CHUNK = 128        # checkpoint every CHUNK papers
BLOCK_DAYS = 15    # batches whose text is held in memory at once

csv.field_size_limit(sys.maxsize)


def csv_files(data_dir: Path, days: list[str] | None = None) -> list[Path]:
    """CSV files that can contain rows of the given batches (a batch spans at most ~10 days back)."""
    files = sorted(data_dir.glob("arxiv_*.csv"))
    if not days:
        return files
    lo = (date.fromisoformat(min(days)) - timedelta(days=10)).strftime("%Y-%m")
    hi = max(days)[:7]
    return [f for f in files if lo <= f.stem.removeprefix("arxiv_") <= hi]


def batch_ids(data_dir: Path) -> dict[str, list[str]]:
    """day -> paper ids (reads only two columns' worth of memory)."""
    out: dict[str, list[str]] = {}
    for path in csv_files(data_dir):
        with path.open(newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                if r.get("announced"):
                    out.setdefault(r["announced"], []).append(r["id"])
    return out


def load_rows(data_dir: Path, wanted: dict[str, set[str]]) -> dict[str, list[dict]]:
    """Text of the wanted papers: day -> rows, scanning only the relevant CSV files."""
    out: dict[str, list[dict]] = {}
    for path in csv_files(data_dir, list(wanted)):
        with path.open(newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                day = r.get("announced")
                if day in wanted and r["id"] in wanted[day]:
                    out.setdefault(day, []).append({"id": r["id"], "title": r["title"], "abstract": r["abstract"]})
    return out


def read_vectors(path: Path) -> tuple[list[str], np.ndarray | None]:
    if not path.exists():
        return [], None
    d = np.load(path)
    return list(d["ids"]), d["vectors"]


def embed_encoder(name: str, days: dict[str, list[str]], data_dir: Path, batch_size: int, enc=None) -> None:
    out_dir = data_dir / "embeddings" / name
    missing: dict[str, set[str]] = {}
    for day, ids in days.items():
        have = set(read_vectors(out_dir / f"{day}.npz")[0])
        todo = {i for i in ids if i not in have}
        if todo:
            missing[day] = todo
    if not missing:
        print(f"[{name}] up to date")
        return

    enc = enc or get_encoder(name)
    out_dir.mkdir(parents=True, exist_ok=True)
    meta = {**enc.describe(), "doc_template": DOC_TEMPLATE, "dtype": "float16", "normalized": True}
    (out_dir / "meta.json").write_text(json.dumps(meta, indent=2) + "\n")

    order = sorted(missing, reverse=True)  # newest first
    total = sum(len(v) for v in missing.values())
    done, t_start = 0, time.time()
    print(f"[{name}] {total} papers in {len(order)} batches to embed", flush=True)
    for b in range(0, len(order), BLOCK_DAYS):
        block = order[b:b + BLOCK_DAYS]
        rows_by_day = load_rows(data_dir, {d: missing[d] for d in block})
        for day in block:
            rows, path = rows_by_day.get(day, []), out_dir / f"{day}.npz"
            # Longest first, so each encoder batch holds texts of similar length (less padding; ~25% faster on
            # real abstracts). Row order inside the .npz does not matter: readers join on ids.
            rows.sort(key=lambda r: len(r["title"]) + len(r["abstract"]), reverse=True)
            for i in range(0, len(rows), CHUNK):  # checkpoint: a crash/timeout loses at most one chunk
                chunk = rows[i:i + CHUNK]
                vecs = enc.encode_documents([DOC_TEMPLATE.format(**r) for r in chunk], batch_size).astype(np.float16)
                ids, old_vecs = read_vectors(path)
                vectors = vecs if old_vecs is None else np.concatenate([old_vecs, vecs])
                tmp = out_dir / f"{day}.tmp.npz"
                np.savez_compressed(tmp, ids=np.array(ids + [r["id"] for r in chunk]), vectors=vectors)
                tmp.replace(path)
                done += len(chunk)
            el = time.time() - t_start
            eta = el / max(done, 1) * (total - done)
            print(f"[{name}] {day}: {len(rows)} papers | {done}/{total} | {done / max(el, 1e-9):.1f} docs/s | ETA {eta / 60:.0f} min", flush=True)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--encoder", default=os.environ.get("EMBED_ENCODERS") or DEFAULT,
                   help="encoder name(s), comma separated (see pipeline/encoders/registry.py)")
    p.add_argument("--data-dir", type=Path, default=Path("data"))
    p.add_argument("--start", type=date.fromisoformat, help="only batches with listing date >= this")
    p.add_argument("--end", type=date.fromisoformat, help="only batches with listing date <= this")
    p.add_argument("--batch-size", type=int, default=16)
    a = p.parse_args()

    days = {d: ids for d, ids in batch_ids(a.data_dir).items()
            if (not a.start or d >= a.start.isoformat()) and (not a.end or d <= a.end.isoformat())}
    if not days:
        sys.exit("no batches found")
    for name in filter(None, (n.strip() for n in a.encoder.split(","))):
        embed_encoder(name, days, a.data_dir, a.batch_size)


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Compute embeddings for every announcement batch that lacks them, per encoder.

    python3 pipeline/embed.py                          # default encoder, all missing batches
    python3 pipeline/embed.py --encoder qwen3-0.6b,bge-m3
    python3 pipeline/embed.py --start 2026-12-01 --end 2026-12-05

Layout (append-only, one small file per batch -> cheap git history):
    data/embeddings/<encoder>/meta.json
    data/embeddings/<encoder>/<announced YYYY-MM-DD>.npz   ids (str[n]) + vectors (float16[n, dim])

Load a batch:  d = np.load(path); d["ids"], d["vectors"]
Idempotent: only papers without a vector are encoded, so it also catches up after missed days.
"""
import argparse
import csv
import json
import os
import sys
import time
from datetime import date
from pathlib import Path

import numpy as np

from encoders import DEFAULT, get_encoder

DOC_TEMPLATE = "{title}\n\n{abstract}"  # bump encoder name if you change this
CHUNK = 128


def load_batches(data_dir: Path) -> dict[str, list[dict]]:
    batches: dict[str, list[dict]] = {}
    for path in sorted(data_dir.glob("arxiv_*.csv")):
        with path.open(newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                if r.get("announced"):
                    batches.setdefault(r["announced"], []).append(r)
    return batches


def read_vectors(path: Path) -> tuple[list[str], np.ndarray | None]:
    if not path.exists():
        return [], None
    d = np.load(path)
    return list(d["ids"]), d["vectors"]


def embed_encoder(name: str, batches: dict[str, list[dict]], data_dir: Path, batch_size: int) -> None:
    out_dir = data_dir / "embeddings" / name
    todo = {}
    for day, rows in batches.items():
        have = set(read_vectors(out_dir / f"{day}.npz")[0])
        missing = [r for r in rows if r["id"] not in have]
        if missing:
            todo[day] = missing
    if not todo:
        print(f"[{name}] up to date")
        return

    enc = get_encoder(name)
    out_dir.mkdir(parents=True, exist_ok=True)
    meta = {**enc.describe(), "doc_template": DOC_TEMPLATE, "dtype": "float16", "normalized": True}
    (out_dir / "meta.json").write_text(json.dumps(meta, indent=2) + "\n")

    for day in sorted(todo, reverse=True):  # newest first
        rows, path = todo[day], out_dir / f"{day}.npz"
        t0 = time.time()
        for i in range(0, len(rows), CHUNK):  # checkpoint every CHUNK papers: a timeout loses little
            chunk = rows[i:i + CHUNK]
            vecs = enc.encode_documents([DOC_TEMPLATE.format(**r) for r in chunk], batch_size).astype(np.float16)
            ids, old_vecs = read_vectors(path)
            vectors = vecs if old_vecs is None else np.concatenate([old_vecs, vecs])
            tmp = out_dir / f"{day}.tmp.npz"
            np.savez_compressed(tmp, ids=np.array(ids + [r["id"] for r in chunk]), vectors=vectors)
            tmp.replace(path)
            print(f"[{name}] {day}: {min(i + CHUNK, len(rows))}/{len(rows)} ({time.time() - t0:.0f}s)", flush=True)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--encoder", default=os.environ.get("EMBED_ENCODERS") or DEFAULT,
                   help="encoder name(s), comma separated (see pipeline/encoders/registry.py)")
    p.add_argument("--data-dir", type=Path, default=Path("data"))
    p.add_argument("--start", type=date.fromisoformat, help="only batches with listing date >= this")
    p.add_argument("--end", type=date.fromisoformat, help="only batches with listing date <= this")
    p.add_argument("--batch-size", type=int, default=16)
    a = p.parse_args()

    batches = load_batches(a.data_dir)
    batches = {d: r for d, r in batches.items()
               if (not a.start or d >= a.start.isoformat()) and (not a.end or d <= a.end.isoformat())}
    if not batches:
        sys.exit("no batches found")
    for name in filter(None, (n.strip() for n in a.encoder.split(","))):
        embed_encoder(name, batches, a.data_dir, a.batch_size)


if __name__ == "__main__":
    main()

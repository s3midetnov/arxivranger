#!/usr/bin/env python3
"""Download a long range of arXiv announcement batches and embed them. Resumable. Needs no git/Claude.

    python3 pipeline/backfill.py --years 2 --encoder sciembed
    python3 pipeline/backfill.py --start 2024-12-01 --end 2026-12-02
    python3 pipeline/backfill.py --benchmark 256            # measure encoder speed first, then exit
    python3 pipeline/backfill.py --years 2 --skip-embed     # only download
    python3 pipeline/backfill.py --years 2 --skip-fetch     # only embed what is already downloaded

Both stages can be interrupted (Ctrl-C, ssh drop, reboot) and re-run: finished batches are skipped.
Output (copy it back with rsync, see pipeline/BACKFILL.md):
    <data-dir>/arxiv_YYYY-MM.csv                              id,title,abstract,link,...,categories,...
    <data-dir>/embeddings/<encoder>/<listing-date>.npz        ids + float16 vectors
"""
import argparse
import os
import sys
import time
from datetime import date, timedelta
from pathlib import Path

from embed import batch_ids, embed_encoder
from encoders import DEFAULT, get_encoder
from fetch_arxiv import DELAY, done_days, fetch_day, latest_listing, mark_done, save

SAMPLE = (
    "Learning transferable representations of scientific documents with contrastive objectives\n\n"
    "We study how contrastive pre-training on citation contexts shapes the geometry of document embeddings. "
    "Starting from a masked language model adapted to scientific text, we train a bi-encoder on tens of millions "
    "of citing sentences paired with the abstracts they cite, using in-batch negatives and a temperature-scaled "
    "InfoNCE loss. We evaluate on retrieval, classification, and recommendation benchmarks spanning many fields, "
    "ablate the training signals, and analyse how the learned space separates disciplines while preserving "
    "fine-grained topical structure. Our results show that citation context is a strong, cheap supervision signal "
    "and that modest model sizes suffice when the data is abundant and well filtered. Code and weights are released."
)


def weekdays(start: date, end: date):
    d = start
    while d <= end:
        if d.weekday() < 5:
            yield d
        d += timedelta(days=1)


def fetch_stage(start: date, end: date, data_dir: Path) -> None:
    done = done_days(data_dir)
    todo = [d for d in weekdays(start, end) if d.isoformat() not in done]
    print(f"[fetch] {len(todo)} batches to download ({len(done)} already stored)", flush=True)
    failed, t0 = [], time.time()
    for attempt in (1, 2):
        for n, day in enumerate(todo, 1):
            try:
                save(fetch_day(day), data_dir)
                mark_done(data_dir, day)
            except Exception as e:  # network trouble: keep going, retry at the end
                print(f"[fetch] {day} FAILED: {e}", file=sys.stderr, flush=True)
                failed.append(day)
            el = time.time() - t0
            print(f"[fetch] {n}/{len(todo)} (attempt {attempt}) ETA {el / n * (len(todo) - n) / 60:.0f} min", flush=True)
            time.sleep(DELAY)
        if not failed:
            break
        todo, failed = failed, []
        print(f"[fetch] retrying {len(todo)} failed batches in 60 s", flush=True)
        time.sleep(60)
    if failed:
        print(f"[fetch] STILL FAILED (re-run the script to retry): {sorted(d.isoformat() for d in failed)}")


def benchmark(name: str, n: int, batch_size: int) -> None:
    enc = get_encoder(name)
    texts = [f"{SAMPLE} [{i}]" for i in range(n)]
    enc.encode_documents(texts[:batch_size], batch_size)  # warm-up
    t = time.time()
    enc.encode_documents(texts, batch_size)
    speed = n / (time.time() - t)
    print(f"{name}: {speed:.1f} docs/s (batch {batch_size}) on one synthetic abstract; "
          f"real papers are slower, measure them with pipeline/bench_real.py")
    for papers in (300_000, 1_000_000, 1_500_000):
        print(f"  {papers:>9,} papers -> {papers / speed / 3600:.1f} h")


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--years", type=float, help="backfill this many years up to the latest batch")
    p.add_argument("--start", type=date.fromisoformat, help="first listing date, YYYY-MM-DD")
    p.add_argument("--end", type=date.fromisoformat, help="last listing date (default: latest batch)")
    p.add_argument("--encoder", default=os.environ.get("EMBED_ENCODERS") or DEFAULT, help="comma separated")
    p.add_argument("--data-dir", type=Path, default=Path("backfill_data"))
    p.add_argument("--batch-size", type=int, help="encoder batch size (default: 64 on GPU, 16 on CPU)")
    p.add_argument("--skip-fetch", action="store_true")
    p.add_argument("--skip-embed", action="store_true")
    p.add_argument("--benchmark", type=int, metavar="N", help="time N documents per encoder and exit")
    a = p.parse_args()

    if a.batch_size is None:
        try:
            import torch
            a.batch_size = 64 if torch.cuda.is_available() else 16
        except ImportError:
            a.batch_size = 16
    names = [n.strip() for n in a.encoder.split(",") if n.strip()]
    if a.benchmark:
        for n in names:
            benchmark(n, a.benchmark, a.batch_size)
        return

    end = a.end or latest_listing()
    if a.start:
        start = a.start
    elif a.years:
        start = end - timedelta(days=round(365.25 * a.years))
    else:
        p.error("give --years or --start")
    print(f"range {start} .. {end}, encoders {names}, data dir {a.data_dir}", flush=True)

    if not a.skip_fetch:
        fetch_stage(start, end, a.data_dir)
    if not a.skip_embed:
        days = {d: ids for d, ids in batch_ids(a.data_dir).items() if start.isoformat() <= d <= end.isoformat()}
        for n in names:
            embed_encoder(n, days, a.data_dir, a.batch_size)
    print(f"done. Copy back with:  rsync -avz --progress <user>@<host>:<path>/{a.data_dir}/ ./{a.data_dir}/")


if __name__ == "__main__":
    main()

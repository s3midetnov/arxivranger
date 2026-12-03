#!/usr/bin/env python3
"""Encoder speed on REAL downloaded papers for a few settings, and how much each setting changes the vectors.

`backfill.py --benchmark` repeats one synthetic ~200-token abstract, so every batch has the same length.
Real title+abstract texts are longer and vary in length (padding inside a batch), so they run slower.
Stop the running backfill first: it shares the GPU and would distort the numbers.

    python3 pipeline/bench_real.py                   # 256 random papers from the newest CSVs
    python3 pipeline/bench_real.py --n 512 --remaining 640000
"""
import argparse
import csv
import os
import random
import subprocess
import time
from pathlib import Path

os.environ["EMBED_DTYPE"] = "float32"  # load full precision once; the fp16 runs convert with .half()

import numpy as np

from backfill import SAMPLE
from embed import CHUNK, DOC_TEMPLATE
from encoders import get_encoder


def load_texts(data_dir: Path, n: int, seed: int) -> list[str]:
    files = sorted(data_dir.glob("arxiv_*.csv"))
    if not files:
        raise SystemExit(f"no arxiv_*.csv in {data_dir}")
    rows: list[dict] = []
    for path in reversed(files):  # newest month first, older ones only if it is too small
        with path.open(newline="", encoding="utf-8") as f:
            rows += [r for r in csv.DictReader(f) if r.get("abstract")]
        if len(rows) >= 4 * n:
            break
    random.Random(seed).shuffle(rows)
    return [DOC_TEMPLATE.format(title=r["title"], abstract=r["abstract"]) for r in rows[:n]]


def other_gpu_processes() -> list[str]:
    try:
        out = subprocess.run(["nvidia-smi", "--query-compute-apps=pid,process_name", "--format=csv,noheader"],
                             capture_output=True, text=True, timeout=20).stdout
    except Exception:
        return []
    return [line.strip() for line in out.splitlines() if line.strip() and line.split(",")[0].strip() != str(os.getpid())]


def run(enc, texts: list[str], lens: np.ndarray, max_len: int, sort: bool, batch_size: int) -> tuple[np.ndarray, float]:
    """Encode like embed.py does (calls of CHUNK papers), optionally after sorting all papers by length."""
    enc.model.max_seq_length = max_len
    order = np.argsort(-lens, kind="stable") if sort else np.arange(len(texts))
    enc.encode_documents(texts[:batch_size], batch_size)  # warm-up
    out = np.empty((len(texts), enc.dim), dtype=np.float32)
    t = time.time()
    for i in range(0, len(texts), CHUNK):
        idx = order[i:i + CHUNK]
        out[idx] = enc.encode_documents([texts[j] for j in idx], batch_size)
    return out, len(texts) / (time.time() - t)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--encoder", default="sciembed")
    p.add_argument("--data-dir", type=Path, default=Path("backfill_data"))
    p.add_argument("--n", type=int, default=256, help="papers per setting")
    p.add_argument("--batch-size", type=int, default=64)
    p.add_argument("--remaining", type=int, default=640_000, help="papers left to embed, for the hours column")
    p.add_argument("--seed", type=int, default=0)
    a = p.parse_args()

    import torch

    if others := other_gpu_processes():
        print("WARNING: other processes use the GPU, numbers will be too low:", "; ".join(others))

    texts = load_texts(a.data_dir, a.n, a.seed)
    enc = get_encoder(a.encoder)
    tok = enc.model.tokenizer
    lens = np.array([len(x) for x in tok(texts, add_special_tokens=True, verbose=False)["input_ids"]])
    print(f"{len(texts)} real papers, tokens per paper: mean {lens.mean():.0f}, median {np.median(lens):.0f}, "
          f"p90 {np.percentile(lens, 90):.0f}, max {lens.max()} | longer than 256: {np.mean(lens > 256):.0%}, "
          f"longer than 512: {np.mean(lens > 512):.0%} | synthetic --benchmark text: {len(tok(SAMPLE)['input_ids'])}")

    settings = [  # (dtype, max tokens, sort by length); fp32 first, then the model is converted once
        ("fp32", 512, False), ("fp32", 512, True), ("fp32", 256, True),
        ("fp16", 512, False), ("fp16", 512, True), ("fp16", 256, True),
    ]
    ref = None
    print(f"\n{'setting':<40}{'docs/s':>8}{'hours for ' + format(a.remaining, ','):>20}   cosine to fp32/512 (mean, worst)")
    for dtype, max_len, sort in settings:
        if dtype == "fp16" and next(enc.model.parameters()).dtype != torch.float16:
            enc.model.half()
        label = f"{dtype} {max_len} tok {'sorted' if sort else 'unsorted'}"
        if (dtype, max_len, sort) == ("fp16", 512, False):
            label += " (= current run)"
        try:
            vecs, speed = run(enc, texts, lens, max_len, sort, a.batch_size)
        except torch.cuda.OutOfMemoryError:
            print(f"{label:<40}out of GPU memory at batch {a.batch_size}")
            torch.cuda.empty_cache()
            continue
        if ref is None:
            ref = vecs
        cos = (vecs * ref).sum(1)
        print(f"{label:<40}{speed:>8.1f}{a.remaining / speed / 3600:>20.1f}   {cos.mean():.4f}, {cos.min():.4f}", flush=True)


if __name__ == "__main__":
    main()

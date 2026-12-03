#!/usr/bin/env python3
"""Export embeddings of the app's current batch (app/data/latest.json) in a browser-friendly format.

For every encoder that has vectors for that batch:
    app/data/latest.<encoder>.f16   raw little-endian float16, shape (n_papers, dim), in latest.json order
                                    (all-zero row = paper without a vector)
and a manifest app/data/embeddings.json:
    {"announced": "...", "encoders": {"<name>": {"dim": 768, "file": "latest.<name>.f16", "present": 2313}}}
"""
import argparse
import json
from pathlib import Path

import numpy as np


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--data-dir", type=Path, default=Path("data"))
    p.add_argument("--app-data", type=Path, default=Path("app/data"))
    a = p.parse_args()

    latest = json.loads((a.app_data / "latest.json").read_text(encoding="utf-8"))
    day, ids = latest["announced"], [x["id"] for x in latest["papers"]]
    for old in a.app_data.glob("latest.*.f16"):
        old.unlink()

    encoders = {}
    for enc_dir in sorted((a.data_dir / "embeddings").glob("*/")):
        path = enc_dir / f"{day}.npz"
        if not path.exists():
            continue
        d = np.load(path)
        row = {i: k for k, i in enumerate(d["ids"])}
        vecs = d["vectors"].astype("<f2")
        out = np.zeros((len(ids), vecs.shape[1]), dtype="<f2")
        present = 0
        for k, i in enumerate(ids):
            if i in row:
                out[k] = vecs[row[i]]
                present += 1
        name = enc_dir.name
        (a.app_data / f"latest.{name}.f16").write_bytes(out.tobytes())
        encoders[name] = {"dim": int(out.shape[1]), "file": f"latest.{name}.f16", "present": present}
        print(f"{name}: {present}/{len(ids)} papers, dim {out.shape[1]}")

    (a.app_data / "embeddings.json").write_text(
        json.dumps({"announced": day, "encoders": encoders}, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()

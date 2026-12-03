#!/usr/bin/env python3
"""Export the most recent announcement batches in a browser-friendly format for app/.

For each of the last N batches (listing dates, from data/arxiv_*.csv):
    app/data/batches/<date>.json                 {"announced": date, "papers": [...]}   (no embeddings)
    app/data/batches/<date>.<encoder>.f16        raw little-endian float16, shape (n_papers, dim), same
                                                 order as the json (all-zero row = paper without a vector)
and a manifest app/data/manifest.json (newest batch first):
    {"batches": [{"date", "file", "count", "encoders": {"<name>": {"dim", "file", "present"}}}]}
Old batch files that fall out of the window are deleted.
"""
import argparse
import csv
import json
from pathlib import Path

import numpy as np


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--data-dir", type=Path, default=Path("data"))
    p.add_argument("--app-data", type=Path, default=Path("app/data"))
    p.add_argument("--recent", type=int, default=3, help="how many latest batches to export")
    a = p.parse_args()

    batches: dict[str, list[dict]] = {}
    for path in sorted(a.data_dir.glob("arxiv_*.csv")):
        with path.open(newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                if r.get("announced"):
                    batches.setdefault(r["announced"], []).append(r)
    days = sorted(batches, reverse=True)[: a.recent]

    out = a.app_data / "batches"
    out.mkdir(parents=True, exist_ok=True)
    keep: set[str] = set()
    manifest = []
    for day in days:
        rows = sorted(batches[day], key=lambda r: r["published"])
        papers = [{
            "id": r["id"], "title": r["title"], "abstract": r["abstract"], "link": r["link"],
            "pdf_link": r["pdf_link"], "primary_category": r["primary_category"],
            "categories": r["categories"].split(), "published": r["published"], "authors": r["authors"],
        } for r in rows]
        (out / f"{day}.json").write_text(
            json.dumps({"announced": day, "papers": papers}, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        keep.add(f"{day}.json")
        entry = {"date": day, "file": f"batches/{day}.json", "count": len(papers), "encoders": {}}

        ids = [r["id"] for r in rows]
        for enc_dir in sorted((a.data_dir / "embeddings").glob("*/")):
            npz = enc_dir / f"{day}.npz"
            if not npz.exists():
                continue
            d = np.load(npz)
            row = {i: k for k, i in enumerate(d["ids"])}
            vecs = d["vectors"].astype("<f2")
            mat = np.zeros((len(ids), vecs.shape[1]), dtype="<f2")
            present = 0
            for k, i in enumerate(ids):
                if i in row:
                    mat[k] = vecs[row[i]]
                    present += 1
            name = f"{day}.{enc_dir.name}.f16"
            (out / name).write_bytes(mat.tobytes())
            keep.add(name)
            entry["encoders"][enc_dir.name] = {"dim": int(mat.shape[1]), "file": f"batches/{name}", "present": present}
        manifest.append(entry)
        print(day, len(papers), {k: v["present"] for k, v in entry["encoders"].items()})

    for f in out.iterdir():
        if f.name not in keep:
            f.unlink()
    (a.app_data / "manifest.json").write_text(json.dumps({"batches": manifest}, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()

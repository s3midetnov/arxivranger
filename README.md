# arxivranger

- `pipeline/fetch_arxiv.py` — downloads arXiv announcement batches into `data/arxiv_YYYY-MM.csv`
  (has an empty `embedding` column reserved for vectors) and `app/data/latest.json`.
  Run via `.github/workflows/arxiv.yml` (daily, or manually for any date / range).
- `app/` — static PWA (no build step): swipe papers, ratings stored locally in IndexedDB.
  Deployed to GitHub Pages by `.github/workflows/pages.yml`.

Local app: `python3 -m http.server --directory app` → http://localhost:8000

## Embeddings
`pipeline/embed.py` encodes every batch that lacks vectors, per encoder, into
`data/embeddings/<encoder>/<listing-date>.npz` (`ids` + float16 `vectors`, L2-normalised) with a `meta.json`.
Encoders are plugins: add one line to `pipeline/encoders/registry.py` (default: `qwen3-0.6b`) and run
`python3 pipeline/embed.py --encoder <name>` or pass `encoders` to the workflow. Encoders never overwrite each other.
Install: `pip3 install torch && pip3 install -r pipeline/requirements-embed.txt` (inside a venv).

## Taste model (app)
Each user gets a logistic regression `p(like) = σ(w·x + b)` over the paper embedding `x` (encoder set in
`app/js/config.js`; vectors exported by `pipeline/export_app.py`). `w`, `b` live in IndexedDB; each rated
paper stores its vector so the model can be retrained at any time. Swipes: right = like, left = dislike,
up = super like (label 1, weight 2), down = ignore (stored, never shown again, not used for training).
After ≥8 labelled papers (≥2 per class) the queue is ranked by predicted probability with ~20% random exploration.

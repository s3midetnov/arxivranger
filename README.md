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

## App (windows)
- **Latest batch** (left button): swipe deck of the newest batch within the user's categories, best predicted
  like-probability first (stable random order until the model is trained). Shows a "≈NN% like" badge.
  A **Cards | List** toggle switches to a browse list (same order, expandable abstracts, optional inline rating
  buttons; rated papers stay in place, dimmed). The choice is remembered.
- **Rate papers** (right button): swipe deck drawn from the last 3 batches to train the model
  (right = like, left = dislike, up = super like, down = ignore). Currently uniform random; no badge, to avoid
  anchoring the labels. The selection lives in `app/js/strategy.js` (`selectForTraining`, with a Thompson-sampling
  TODO); the latest-batch ordering is `rankLatest` in the same file.
- **First run**: Welcome (what the app does) → Choose topics → All set (buttons to Latest batch / Rate papers).
  Shown once; Settings has "Show introduction" to re-read the explanation.
- ☰ Library and ⚙ Settings (categories + taste model) are in the header.
- `pipeline/export_app.py` writes the last 3 batches + vectors to `app/data/` (run by the daily workflow).

## Taste model (app)
Each user gets a logistic regression `p(like) = σ(w·x + b)` over the paper embedding `x` (encoder set in
`app/js/config.js`). `w`, `b` live in IndexedDB; each rated paper stores its vector so the model can be retrained
any time. Labels: like = 1, super like = 1 (weight 2), dislike = 0, ignore = 0.25 (soft label: mildly negative). Trains after ≥8 labelled papers
(≥2 per class), in a Web Worker.

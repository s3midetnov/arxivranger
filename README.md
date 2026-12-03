# arxivranger

- `pipeline/fetch_arxiv.py` — downloads arXiv announcement batches into `data/arxiv_YYYY-MM.csv`
  (has an empty `embedding` column reserved for vectors) and `app/data/latest.json`.
  Run via `.github/workflows/arxiv.yml` (daily, or manually for any date / range).
- `app/` — static PWA (no build step): swipe papers, ratings stored locally in IndexedDB.
  Deployed to GitHub Pages by `.github/workflows/pages.yml`.

Local app: `python3 -m http.server --directory app` → http://localhost:8000

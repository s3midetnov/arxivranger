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
Same card UI in both windows, drawn as a stack (the next two papers are rendered behind the top card and peek out at
the bottom-right; they slide forward on swipe) (right = like, left = dislike, up = super like, down = ignore), different behaviour.
The button at the top left is Undo in Explore and "previous card" in Latest.
- **Latest**: a cyclic deck over the whole newest batch within the user's topics, best predicted like-probability
  first (stable random order until the model is trained; re-ordered with the current model after each full cycle).
  Like / dislike / super like store a rating (they train the model) and show the next card; swiping down is just "next" (labelled NEXT,
  nothing stored, as if the card was not seen). The top-left button shows the previous card, `(i-1) mod n`.
  Cards stay in the ring; an already-rated card shows "✓ Like" etc. and can be re-rated.
- **Explore**: swipe deck drawn from the last 3 batches to train the model; every swipe is stored (ignore = soft
  label 0.25); the top-left button undoes the last swipe (one level). No match badge, to avoid anchoring labels.
  Selection lives in `app/js/strategy.js` (`selectForTraining`, with a Thompson-sampling TODO; `rankLatest` orders Latest).
- **First run**: Welcome (what the app does) → Choose topics → All set (buttons to Latest / Explore). Shown once;
  Settings has "Show introduction".
- ☰ Library and ⚙ Settings (topics + taste model) are in the header.
- `pipeline/export_app.py` writes the last 3 batches + vectors to `app/data/` (run by the daily workflow).

## Taste model (app)
Each user gets a logistic regression `p(like) = σ(w·x + b)` over the paper embedding `x` (encoder set in
`app/js/config.js`). `w`, `b` live in IndexedDB; each rated paper stores its vector so the model can be retrained
any time. Labels: like = 1, super like = 1 (weight 2), dislike = 0, ignore = 0.25 (soft label: mildly negative). Trains after ≥8 labelled papers
(≥2 per class), in a Web Worker.

## LaTeX
Titles/abstracts are rendered with KaTeX (`app/vendor/katex`, vendored so it works offline): `$..$`, `$$..$$`,
`\(..\)`, `\[..\]`. Unsupported TeX (mostly paper-specific macros such as `\calL`) stays visible as grey plain text.

## Accounts, backup and migration
- **Optional Google sign-in** (bearer-token sessions from `server/`, FastAPI + SQLite): `docs/google-auth-setup.md`, deploy and backups in `docs/server.md`. Off until `GOOGLE_CLIENT_ID` and `API_BASE` are set in `app/js/config.js`.
- **Settings -> Backup & data:** full export/import of everything stored on the device, and "Erase data on this device".
- **Moving to a custom domain later without data loss:** `docs/migration.md`.
- A CSP `<meta>` in `app/index.html` restricts scripts to our own files and Google Identity Services.

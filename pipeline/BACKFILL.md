# Backfilling a big dataset on a remote machine

Everything needed is the `pipeline/` folder (plain Python, no git, no Claude).

```bash
# 1. on your Mac: copy the folder (re-run any time the code changes)
rsync -av --exclude __pycache__ pipeline/ user@host:arxivranger/pipeline/

# 2. on the remote: one-time setup, then measure speed BEFORE committing to the full run
ssh user@host
cd arxivranger && bash pipeline/remote_setup.sh
source venv/bin/activate
python3 pipeline/backfill.py --benchmark 256          # prints docs/s and hours for 300k / 1M / 1.5M papers

# 3. run it detached (survives ssh drops); safe to start again if it ever stops
tmux new -s backfill      # or: nohup ... &
python3 pipeline/backfill.py --years 2 --encoder sciembed 2>&1 | tee -a backfill.log

# 4. on your Mac: pull results (works while it is still running, and is incremental)
rsync -avz --progress user@host:arxivranger/backfill_data/ ./backfill_data/
```

* **Stages**: (1) download every weekday batch (arXiv asks for ≥3 s between requests, one thread: expect about
  20 s per batch, i.e. roughly 3 h for 2 years), (2) embed. Use `--skip-embed` / `--skip-fetch` to run them separately.
* **Resumable**: re-running skips downloaded batches and papers that already have vectors.
* **Embedding speed decides everything.** 2 years is ~1M papers. On an 8-core laptop CPU SciEmbed does ~3.7 docs/s
  (≈ 75 h). A GPU is 100× faster. Run `--benchmark` first.
* **Several encoders**: `--encoder sciembed,qwen3-0.6b` (each gets its own folder). Qwen is ~2.5× slower.
* **Output** in `backfill_data/`: `arxiv_YYYY-MM.csv` (all text + categories) and
  `embeddings/<encoder>/<date>.npz` (`ids`, float16 `vectors`).
* **Keep it out of git**: 2 years is a few GB. `backfill_data/` is in `.gitignore`.

## Older papers of one field (e.g. all of math) via OAI-PMH

arXiv asks for bulk metadata to come through OAI-PMH, not the search API. `fetch_oai.py` harvests one set
(default `math`) into `oai_raw/<set>.jsonl`, then adds the papers older than the backfill
to `backfill_data/` with the same columns and text cleaning as the API path, so their vectors are comparable.

```bash
python3 pipeline/fetch_oai.py harvest      # resumable; a few hours for math
python3 pipeline/fetch_oai.py check        # overlap with the API backfill must be ~100% identical;
                                           # also shows whether papers only cross-listed to math are in the set
python3 pipeline/fetch_oai.py import       # prints the backfill.py --skip-fetch command that embeds them
```

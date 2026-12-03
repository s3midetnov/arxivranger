#!/usr/bin/env bash
# One-time setup on the remote machine. Run from anywhere:  bash pipeline/remote_setup.sh
# Creates ./venv next to the pipeline/ folder and installs torch (CUDA build if an NVIDIA GPU is present).
set -euo pipefail
cd "$(dirname "$0")/.."
python3 -m venv venv
. venv/bin/activate
pip install -U pip
if command -v nvidia-smi >/dev/null 2>&1; then
  pip install torch                                          # default wheel ships CUDA support
else
  pip install torch --index-url https://download.pytorch.org/whl/cpu
fi
pip install -r pipeline/requirements-embed.txt
python3 - <<'PY'
import torch
print("torch", torch.__version__, "| cuda available:", torch.cuda.is_available(),
      "| cpus:", __import__("os").cpu_count())
PY
echo "Setup done. Next:  source venv/bin/activate && python3 pipeline/backfill.py --benchmark 256"

import hashlib

import numpy as np

from .base import Encoder


class HashEncoder(Encoder):
    """Deterministic bag-of-words hashing. No model, no downloads: for tests / CI dry runs only."""

    def __init__(self, dim: int = 256):
        self.name, self.dim = f"hash-{dim}", dim

    def encode_documents(self, texts, batch_size=16):
        out = np.zeros((len(texts), self.dim), dtype=np.float32)
        for i, t in enumerate(texts):
            for w in t.lower().split():
                out[i, int(hashlib.md5(w.encode()).hexdigest(), 16) % self.dim] += 1
        norms = np.linalg.norm(out, axis=1, keepdims=True)
        return out / np.maximum(norms, 1e-9)

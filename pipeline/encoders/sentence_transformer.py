import os

import numpy as np

from .base import Encoder


class SentenceTransformerEncoder(Encoder):
    """Any model loadable with sentence-transformers (Qwen3-Embedding, BGE, E5, ...)."""

    def __init__(self, name: str, model_id: str, max_seq_length: int = 256,
                 query_prompt_name: str | None = None, revision: str | None = None, **model_kwargs):
        import torch
        from sentence_transformers import SentenceTransformer  # heavy import: keep lazy

        # float16 only on CUDA GPUs with fast fp16 (Volta, compute capability 7.0, and newer). float32 on CPU
        # (bf16/fp16 are very slow there) and on older GPUs: on a Pascal GTX 1050 Ti fp16 ran 4.6x slower than
        # fp32 on real abstracts (pipeline/bench_real.py). Override with EMBED_DTYPE.
        on_cuda = torch.cuda.is_available() and os.environ.get("EMBED_DEVICE") != "cpu"
        default_dtype = "float16" if on_cuda and torch.cuda.get_device_capability()[0] >= 7 else "float32"
        model_kwargs.setdefault("model_kwargs", {})["dtype"] = getattr(torch, os.environ.get("EMBED_DTYPE") or default_dtype)

        self.name, self.model_id, self.query_prompt_name, self.revision = name, model_id, query_prompt_name, revision
        self.model = SentenceTransformer(model_id, revision=revision, device=os.environ.get("EMBED_DEVICE") or None,
                                         **model_kwargs)
        self.model.max_seq_length = max_seq_length
        self.max_seq_length = max_seq_length
        self.dim = self.model.get_sentence_embedding_dimension()  # (renamed get_embedding_dimension in newer versions)

    def _encode(self, texts, batch_size, **kw) -> np.ndarray:
        return self.model.encode(texts, batch_size=batch_size, normalize_embeddings=True,
                                 convert_to_numpy=True, show_progress_bar=False, **kw).astype(np.float32)

    def encode_documents(self, texts, batch_size=16):
        return self._encode(texts, batch_size)

    def encode_queries(self, texts, batch_size=16):
        kw = {"prompt_name": self.query_prompt_name} if self.query_prompt_name else {}
        return self._encode(texts, batch_size, **kw)

    def describe(self):
        return {**super().describe(), "model_id": self.model_id, "revision": self.revision,
                "max_seq_length": self.max_seq_length}

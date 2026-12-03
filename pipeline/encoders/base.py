from abc import ABC, abstractmethod

import numpy as np


class Encoder(ABC):
    """Text -> vector. Implement this to add an encoder, then register it in registry.py.

    Contract: returned arrays are float32, shape (n, dim), L2-normalised
    (so cosine similarity == dot product).
    """

    name: str  # storage key: vectors live in data/embeddings/<name>/. Never reuse a name for a different model.
    dim: int

    @abstractmethod
    def encode_documents(self, texts: list[str], batch_size: int = 16) -> np.ndarray:
        """Embed papers (title + abstract)."""

    def encode_queries(self, texts: list[str], batch_size: int = 16) -> np.ndarray:
        """Embed search queries / user profiles. Override if the model uses instructions/prompts."""
        return self.encode_documents(texts, batch_size)

    def describe(self) -> dict:
        """Written to meta.json next to the vectors for reproducibility."""
        return {"name": self.name, "dim": self.dim, "class": type(self).__name__}

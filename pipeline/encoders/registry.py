"""Encoder registry. To experiment with a new encoder add ONE line below, then run with
`--encoder <name>` (or the `encoders` workflow input). Each encoder writes to its own folder,
so encoders never overwrite each other. Factories are lazy: nothing heavy loads until used."""
from typing import Callable

from .base import Encoder


def _st(name: str, model_id: str, **kw) -> Callable[[], Encoder]:
    def make() -> Encoder:
        from .sentence_transformer import SentenceTransformerEncoder
        return SentenceTransformerEncoder(name, model_id, **kw)
    return make


def _hash(dim: int) -> Callable[[], Encoder]:
    def make() -> Encoder:
        from .hashing import HashEncoder
        return HashEncoder(dim)
    return make


REGISTRY: dict[str, Callable[[], Encoder]] = {
    "qwen3-0.6b": _st("qwen3-0.6b", "Qwen/Qwen3-Embedding-0.6B", max_seq_length=256, query_prompt_name="query"),
    # SciEmbed: 149M ModernBERT-base, 768-d (Matryoshka), 512 tokens, trained on citation contexts.
    # Revision pinned: the stored vectors (daily data/ and the 2-year backfill) were computed with this commit;
    # an update of the weights on the Hub would silently put new vectors into a different space.
    "sciembed": _st("sciembed", "J0nasW/sciembed-full", max_seq_length=512,
                    revision="f3fd892094bf94e3afaed87a2bca6d6e95798419"),
    "hash-256": _hash(256),  # test encoder
    # "qwen3-4b": _st("qwen3-4b", "Qwen/Qwen3-Embedding-4B", query_prompt_name="query"),
    # "bge-m3": _st("bge-m3", "BAAI/bge-m3"),
}
DEFAULT = "sciembed"  # what the daily job computes (the app ranks with it); comma-separate for several


def get_encoder(name: str) -> Encoder:
    if name not in REGISTRY:
        raise SystemExit(f"unknown encoder {name!r}; known: {', '.join(REGISTRY)}")
    return REGISTRY[name]()

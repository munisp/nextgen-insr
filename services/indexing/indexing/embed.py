"""Embedding generation using sentence-transformers (CPU)."""
# 2026-12-02 W17-A

from __future__ import annotations

import logging
from typing import Any

import numpy as np

logger = logging.getLogger("indexing.embed")


class Embedder:
    def __init__(self, model_name: str) -> None:
        self.model_name = model_name
        self._model: Any | None = None

    def _load(self) -> Any:
        if self._model is None:
            try:
                from sentence_transformers import SentenceTransformer
            except ImportError as e:
                raise RuntimeError("sentence-transformers not installed — embedding unavailable") from e
            logger.info("Loading embedding model: %s", self.model_name)
            self._model = SentenceTransformer(self.model_name)
        return self._model

    def encode(self, texts: list[str]) -> list[list[float]]:
        model = self._load()
        embeddings = model.encode(texts, convert_to_numpy=True, show_progress_bar=False)
        return embeddings.tolist()

    @property
    def dimension(self) -> int:
        model = self._load()
        return model.get_sentence_embedding_dimension()

"""Text extraction + chunking + regex-based entity extraction."""
# 2026-12-02 W17-A

from __future__ import annotations

import re
from dataclasses import dataclass


@dataclass(frozen=True)
class ExtractedEntity:
    entity_type: str
    entity_value: str
    confidence: float


ENTITY_PATTERNS: dict[str, re.Pattern] = {
    "policy_no": re.compile(r"\b(POL-[A-Z0-9]{4,}| Policy\s*#?\s*([A-Z0-9-]{5,}))", re.IGNORECASE),
    "claim_no": re.compile(r"\b(CLM-[A-Z0-9]{4,}|Claim\s*#?\s*([A-Z0-9-]{5,}))", re.IGNORECASE),
    "phone": re.compile(r"\b(\+234[ -]?[0-9]{10}|0[7-9][0-1][0-9]{8})\b"),
    "plate": re.compile(r"\b([A-Z]{3}-[0-9]{3}[A-Z]{2}| [A-Z]{2,3}[ -]?[0-9]{2,4}[A-Z]{2})\b"),
    "imei": re.compile(r"\b([0-9]{15})\b"),
}


def extract_entities(text: str) -> list[ExtractedEntity]:
    entities: list[ExtractedEntity] = []
    for entity_type, pattern in ENTITY_PATTERNS.items():
        for match in pattern.finditer(text):
            value = match.group(1) or match.group(0)
            entities.append(ExtractedEntity(entity_type=entity_type, entity_value=value.strip(), confidence=1.0))
    return entities


def chunk_text(text: str, chunk_size: int = 512, chunk_overlap: int = 64) -> list[str]:
    if not text:
        return []
    chunks: list[str] = []
    start = 0
    while start < len(text):
        end = start + chunk_size
        chunk = text[start:end]
        chunks.append(chunk)
        start = end - chunk_overlap
        if start <= 0:
            break
    return chunks

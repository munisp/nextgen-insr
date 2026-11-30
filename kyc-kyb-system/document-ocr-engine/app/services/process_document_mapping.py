"""Adapter-contract mapping for POST /process-document.

2026-11-30 (W7-B): server/_core/kycClient.ts:989-1023 (`processDocument`)
posts ``{image, document_type}`` to ``$PADDLEOCR_SERVICE_URL/process-document``
and reads ``fields.{name|full_name, dob|date_of_birth, id_number|bvn|nin}``,
``confidence|overall_confidence`` and ``fraud_indicators``. The TS document
types are kebab-cased (``drivers-licence`` etc.). This module is the pure
(no-PaddleOCR-import) mapping layer so the contract is unit-testable without
the heavy OCR runtime.
"""

from app.models.schemas import DocumentType, ExtractedField

# kycClient.ts sends documentType.toLowerCase().replace("_", "-")
TS_DOCTYPE_MAP: dict[str, DocumentType] = {
    "nin": DocumentType.NIN_SLIP,
    "bvn-card": DocumentType.BVN_SLIP,
    "passport": DocumentType.PASSPORT,
    "drivers-licence": DocumentType.DRIVERS_LICENSE,
    "voter-card": DocumentType.VOTERS_CARD,
}

# Engine field_name -> canonical adapter field keys. The adapter reads
# fields.name/full_name, fields.dob/date_of_birth, fields.id_number/bvn/nin.
FIELD_KEY_MAP: dict[str, str] = {
    "full_name": "full_name",
    "date_of_birth": "date_of_birth",
    "nin_number": "nin",
    "bvn_number": "bvn",
    "passport_number": "id_number",
    "license_number": "id_number",
    "expiry_date": "expiry_date",
    "phone": "phone",
    "address": "address",
    "rc_number": "rc_number",
}


def map_ts_document_type(raw: str) -> DocumentType | None:
    """Map a TS-side document type string to the engine enum (None if unknown)."""
    return TS_DOCTYPE_MAP.get(raw.strip().lower())


def build_fields_dict(extracted_fields: list[ExtractedField]) -> dict[str, str]:
    """Flatten engine ExtractedField list into the adapter's fields dict.

    Also mirrors the NIN/BVN values under ``id_number`` so the adapter's
    ``id_number ?? bvn ?? nin`` lookup chain always resolves.
    """
    fields: dict[str, str] = {}
    for f in extracted_fields:
        key = FIELD_KEY_MAP.get(f.field_name)
        if key and key not in fields:
            fields[key] = f.value
    for src in ("nin", "bvn"):
        if src in fields and "id_number" not in fields:
            fields["id_number"] = fields[src]
    return fields


def failed_check_to_indicator(check_name: str, details: str) -> str:
    """Render a failed validation check as a fraud indicator string."""
    return f"{check_name}_failed: {details}"[:200]

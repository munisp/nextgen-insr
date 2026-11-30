"""POST /process-document — compatibility route for the TS OCR adapter.

2026-11-30 (W7-B): server/_core/kycClient.ts:989-1023 posts
``{image, document_type}`` here and reads ``{fields, confidence,
fraud_indicators}``. This route drives the REAL pipeline (PaddleOCR
extraction + classical-CV validation) and maps the result onto that contract.

Fail-closed contract with the consumer (server/routers/kyc.ts:527-531 —
passes only when confidence >= 0.6 AND fraud_indicators is empty): any
extraction failure or rejected validation check lowers confidence and/or
adds a fraud indicator, so a degraded engine can never produce a pass.
"""

import time

import structlog
from fastapi import APIRouter
from pydantic import BaseModel, Field

from app.models.schemas import (
    DocumentType,
    DocumentValidateRequest,
    ExtractionStatus,
    OCRRequest,
)
from app.services import paddleocr_service, visual_feature_service
from app.services.process_document_mapping import (
    build_fields_dict,
    failed_check_to_indicator,
    map_ts_document_type,
)

logger = structlog.get_logger(__name__)

router = APIRouter(tags=["adapter-compat"])


class ProcessDocumentRequest(BaseModel):
    image: str = Field(..., description="Base64-encoded document image")
    document_type: str = Field(
        default="nin",
        description="TS-side type: nin|bvn-card|passport|drivers-licence|voter-card",
    )
    session_id: str = Field(default="process-document")


class ProcessDocumentResponse(BaseModel):
    document_type: str
    status: str
    fields: dict[str, str] = Field(default_factory=dict)
    confidence: float = Field(default=0.0, ge=0.0, le=1.0)
    fraud_indicators: list[str] = Field(default_factory=list)
    processing_time_ms: float = 0.0


@router.post("/process-document", response_model=ProcessDocumentResponse)
async def process_document(request: ProcessDocumentRequest) -> ProcessDocumentResponse:
    """OCR + validate an identity document against the kycClient adapter contract."""
    start = time.monotonic()
    doc_type = map_ts_document_type(request.document_type) or DocumentType.UNKNOWN

    ocr_result = await paddleocr_service.extract_text(
        OCRRequest(
            image_base64=request.image,
            session_id=request.session_id,
            document_type=doc_type if doc_type != DocumentType.UNKNOWN else None,
        )
    )

    fraud_indicators: list[str] = []
    confidence = ocr_result.overall_confidence

    if ocr_result.status == ExtractionStatus.FAILED:
        # Fail-closed: consumer requires confidence >= 0.6 and no indicators.
        confidence = 0.0
        fraud_indicators.append("ocr_extraction_failed")
    else:
        validation = await visual_feature_service.validate_document(
            DocumentValidateRequest(
                image_base64=request.image,
                session_id=request.session_id,
                document_type=ocr_result.document_type,
            )
        )
        for check in validation.checks:
            if not check.passed:
                fraud_indicators.append(
                    failed_check_to_indicator(check.check_name, check.details)
                )
        if validation.tampering_score >= 0.4:
            fraud_indicators.append(
                f"tampering_suspected: score={validation.tampering_score:.3f}"
            )

    elapsed = round((time.monotonic() - start) * 1000, 2)
    return ProcessDocumentResponse(
        document_type=request.document_type,
        status=ocr_result.status.value,
        fields=build_fields_dict(ocr_result.extracted_fields),
        confidence=round(confidence, 4),
        fraud_indicators=fraud_indicators,
        processing_time_ms=elapsed,
    )

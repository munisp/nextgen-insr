"""Document OCR, classification, validation, and parsing API routes."""

from fastapi import APIRouter

from app.models.schemas import (
    DoclingParseRequest,
    DoclingParseResponse,
    DocumentClassifyRequest,
    DocumentClassifyResponse,
    DocumentValidateRequest,
    DocumentValidateResponse,
    OCRRequest,
    OCRResponse,
)

# 2026-11-30 (W7-B): vlm_service was renamed to visual_feature_service — it is
# classical-CV heuristics, NOT a vision-language model (see module docstring).
from app.services import docling_service, paddleocr_service, visual_feature_service

router = APIRouter(prefix="/api/v1", tags=["documents"])


@router.post("/ocr/extract", response_model=OCRResponse)
async def extract_text(request: OCRRequest) -> OCRResponse:
    """Extract text from document image using PaddleOCR."""
    return await paddleocr_service.extract_text(request)


@router.post("/document/classify", response_model=DocumentClassifyResponse)
async def classify_document(request: DocumentClassifyRequest) -> DocumentClassifyResponse:
    """Classify document type using classical-CV visual feature analysis.

    2026-11-30 (W7-B): heuristic classifier, not a VLM — weak signal only.
    """
    return await visual_feature_service.classify_document(request)


@router.post("/document/validate", response_model=DocumentValidateResponse)
async def validate_document(request: DocumentValidateRequest) -> DocumentValidateResponse:
    """Validate document authenticity — heuristic tampering, quality, dimensions.

    2026-11-30 (W7-B): heuristic checks only; one signal among several.
    """
    return await visual_feature_service.validate_document(request)


@router.post("/document/parse", response_model=DoclingParseResponse)
async def parse_document(request: DoclingParseRequest) -> DoclingParseResponse:
    """Parse complex documents (PDF, multi-page) using Docling."""
    return await docling_service.parse_document(request)


@router.post("/ocr/extract-and-validate")
async def extract_and_validate(request: OCRRequest) -> dict:
    """Combined: OCR extraction + document validation in one call."""
    ocr_result = await paddleocr_service.extract_text(request)

    validate_req = DocumentValidateRequest(
        image_base64=request.image_base64,
        session_id=request.session_id,
        document_type=ocr_result.document_type,
    )
    validation = await visual_feature_service.validate_document(validate_req)

    return {
        "session_id": request.session_id,
        "ocr": ocr_result.model_dump(),
        "validation": validation.model_dump(),
    }

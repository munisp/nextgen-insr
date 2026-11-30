"""Deepfake detection API routes (adapter contract: kycClient.ts:336-355)."""

from fastapi import APIRouter

from app.models.schemas import DeepfakeDetectRequest, DeepfakeDetectResponse
from app.services import detector

router = APIRouter(tags=["deepfake"])


@router.post("/deepfake/detect", response_model=DeepfakeDetectResponse)
async def detect_deepfake(request: DeepfakeDetectRequest) -> DeepfakeDetectResponse:
    """Assess whether an image is an authentic capture or a deepfake/spoof.

    Fail-closed: is_real=true is only returned for confidently authentic
    images with a detected face; every failure mode returns is_real=false.
    """
    return await detector.detect(request)

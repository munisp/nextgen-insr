"""Request/response models for the deepfake detection service.

2026-11-30 (W7-B): response field names match the existing TS adapters
exactly (server/_core/kycClient.ts:336-355 and
server/routers/biometricAuth.ts:213-237): is_real, confidence,
deepfake_probability, deepfake_type, analysis.
"""

from datetime import datetime

from pydantic import BaseModel, Field


class DeepfakeDetectRequest(BaseModel):
    image_base64: str = Field(..., description="Base64-encoded face/selfie image")
    session_id: str = Field(default="deepfake-detect")


class DeepfakeDetectResponse(BaseModel):
    # Adapter contract fields (kycClient.ts:348-354).
    is_real: bool = Field(
        ...,
        description="True ONLY when the image is confidently authentic. "
        "Any uncertainty, missing signal, or error resolves to false (fail-closed).",
    )
    confidence: float = Field(..., ge=0.0, le=1.0)
    deepfake_probability: float = Field(..., ge=0.0, le=1.0)
    deepfake_type: str = Field(
        ...,
        description="none|heuristic_spoof|onnx_flagged|uncertain|undetermined|error",
    )
    analysis: dict = Field(default_factory=dict)
    # Extra operational fields (ignored by existing adapters).
    session_id: str = ""
    backend: str = Field(default="heuristic", description="heuristic|onnx+heuristic")
    processing_time_ms: float = 0.0
    timestamp: datetime = Field(default_factory=datetime.utcnow)


class HealthResponse(BaseModel):
    status: str
    version: str
    backend: str
    onnx_model_loaded: bool
    face_detector: str
    uptime_seconds: float
    # 2026-11-30 (W7-B): explicit honesty field — what this service is and isn't.
    capability_statement: str

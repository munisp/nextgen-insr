"""Deepfake Detection Service — FastAPI application entry point.

2026-11-30 (W7-B): greenfield implementation behind the EXISTING adapter
contract (server/_core/kycClient.ts:336-355, DEEPFAKE_SERVICE_URL :8106).
The service is an honest signal: classical-forensics heuristic ensemble plus
an optional operator-supplied ONNX model. It ships no weights and makes no
accuracy claims — see README.md.
"""

import time

import structlog
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.models.schemas import HealthResponse
from app.routers.deepfake import router as deepfake_router
from app.services import onnx_backend

logger = structlog.get_logger(__name__)

CAPABILITY_STATEMENT = (
    "Heuristic image-forensics ensemble (moire/texture/frequency/color/edge/"
    "jpeg-grid) + optional operator-supplied ONNX anti-spoofing model. "
    "No bundled weights; no measured accuracy claim; one signal among "
    "several; fail-closed (uncertainty rejects)."
)

app = FastAPI(
    title="Deepfake Detection Service",
    description=CAPABILITY_STATEMENT,
    version="1.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(deepfake_router)

_start_time = time.monotonic()


@app.get("/health", response_model=HealthResponse)
async def health() -> HealthResponse:
    status = onnx_backend.backend_status()
    return HealthResponse(
        status="healthy",
        version="1.0.0",
        backend="onnx+heuristic" if status["onnx_model_loaded"] else "heuristic",
        onnx_model_loaded=status["onnx_model_loaded"],
        face_detector="opencv-haar-frontalface (bundled with opencv-python)",
        uptime_seconds=round(time.monotonic() - _start_time, 2),
        capability_statement=CAPABILITY_STATEMENT,
    )


@app.get("/ready")
async def readiness() -> dict:
    status = onnx_backend.backend_status()
    return {
        "ready": True,
        "backend": "onnx+heuristic" if status["onnx_model_loaded"] else "heuristic",
        "onnx_load_error": status["load_error"],
    }

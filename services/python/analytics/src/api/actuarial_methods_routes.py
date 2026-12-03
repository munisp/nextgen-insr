"""FastAPI REST routes for actuarial methods — TS-side consumption.

Wraps the real GLM + IBNR engines. Fail-closed: empty DB → 422
INSUFFICIENT_DATA, never fabricated numbers.

2026-12-06 W27: actuarial methods core, part 1 of 2.
"""

from typing import Dict, Any, Optional
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from actuarial.glm_pricing import GlmPricingEngine, InsufficientDataError as GlmDataError
from actuarial.ibnr_engine import IbnrEngine, InsufficientDataError as IbnrDataError

router = APIRouter(prefix="/actuarial-methods", tags=["actuarial"])

glm_engine = GlmPricingEngine()
ibnr_engine = IbnrEngine()


class GlmPricingRequest(BaseModel):
    product_line: str = Field(..., min_length=1, max_length=64)
    period_start: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    period_end: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    segment_col: str = Field(default="coverage_type", max_length=64)


class IbnrRequest(BaseModel):
    product_line: str = Field(..., min_length=1, max_length=64)
    valuation_date: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    method: str = Field(default="chainladder", pattern=r"^(chainladder|bf)$")
    triangle_type: str = Field(default="paid", pattern=r"^(paid|incurred)$")
    expected_loss_ratio: Optional[float] = Field(default=None, ge=0.0, le=1.0)
    earned_premium_by_origin: Optional[Dict[str, float]] = Field(default=None)


@router.post("/glm-pricing")
def run_glm_pricing(req: GlmPricingRequest) -> Dict[str, Any]:
    try:
        result = glm_engine.blended_pure_premium(
            product_line=req.product_line,
            period_start=req.period_start,
            period_end=req.period_end,
            segment_col=req.segment_col,
        )
    except GlmDataError as e:
        raise HTTPException(
            status_code=422,
            detail={"error": "INSUFFICIENT_DATA", "message": str(e)},
        )
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail={"error": "ENGINE_ERROR", "message": str(e)},
        )
    return result


@router.post("/ibnr")
def run_ibnr(req: IbnrRequest) -> Dict[str, Any]:
    try:
        if req.method == "chainladder":
            result = ibnr_engine.run_chain_ladder(
                product_line=req.product_line,
                valuation_date=req.valuation_date,
                triangle_type=req.triangle_type,
            )
        elif req.method == "bf":
            if req.expected_loss_ratio is None:
                raise HTTPException(
                    status_code=422,
                    detail={"error": "MISSING_PARAM", "message": "expected_loss_ratio required for BF"},
                )
            ep_map = {
                int(k): v for k, v in (req.earned_premium_by_origin or {}).items()
            }
            result = ibnr_engine.run_bf(
                product_line=req.product_line,
                valuation_date=req.valuation_date,
                expected_loss_ratio=req.expected_loss_ratio,
                earned_premium_by_origin=ep_map,
                triangle_type=req.triangle_type,
            )
        else:
            raise HTTPException(
                status_code=422,
                detail={"error": "INVALID_METHOD", "message": f"Unknown method: {req.method}"},
            )
    except IbnrDataError as e:
        raise HTTPException(
            status_code=422,
            detail={"error": "INSUFFICIENT_DATA", "message": str(e)},
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail={"error": "ENGINE_ERROR", "message": str(e)},
        )
    return result


@router.get("/health")
def health() -> Dict[str, str]:
    return {"status": "ok", "version": "w27-1.0.0"}

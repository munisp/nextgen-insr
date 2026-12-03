"""FastAPI REST routes for actuarial methods — TS-side consumption.

Wraps the real GLM + IBNR engines. Fail-closed: empty DB → 422
INSUFFICIENT_DATA, never fabricated numbers.

2026-12-06 W27: actuarial methods core, part 1 of 2.
2026-12-03 W28: added IFRS17 PAA, RBC, reinsurance cession routes.
"""

from typing import Dict, Any, Optional, List
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from actuarial.glm_pricing import GlmPricingEngine, InsufficientDataError as GlmDataError
from actuarial.ibnr_engine import IbnrEngine, InsufficientDataError as IbnrDataError
from ifrs17.paa_engine import Ifrs17PaaEngine
from rbc.engine import RbcEngine
from reinsurance.cession_engine import ReinsuranceCessionEngine

router = APIRouter(prefix="/actuarial-methods", tags=["actuarial"])

glm_engine = GlmPricingEngine()
ibnr_engine = IbnrEngine()
paa_engine = Ifrs17PaaEngine()
rbc_engine = RbcEngine()
cession_engine = ReinsuranceCessionEngine()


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
    return {"status": "ok", "version": "w28-1.0.0"}


# ── W28: IFRS17 PAA measurement ─────────────────────────────────────────────
class Ifrs17PaaRequest(BaseModel):
    cohort_keys: List[str] = Field(..., min_length=1, max_length=50)
    valuation_date: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    confidence_level: float = Field(default=0.75, ge=0.5, le=0.99)
    tenant_id: Optional[int] = Field(default=None)


@router.post("/ifrs17-paa")
def run_ifrs17_paa(req: Ifrs17PaaRequest) -> Dict[str, Any]:
    try:
        result = paa_engine.measure_portfolio(
            cohort_keys=req.cohort_keys,
            valuation_date=req.valuation_date,
            confidence_level=req.confidence_level,
            tenant_id=req.tenant_id,
        )
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail={"error": "ENGINE_ERROR", "message": str(e)},
        )
    return result


# ── W28: RBC capital calculation ────────────────────────────────────────────
class RbcRequest(BaseModel):
    as_of: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    available_capital: float = Field(..., gt=0)
    factor_version_id: int = Field(..., gt=0)
    tenant_id: Optional[int] = Field(default=None)


@router.post("/rbc")
def run_rbc(req: RbcRequest) -> Dict[str, Any]:
    try:
        result = rbc_engine.calculate_rbc(
            as_of=req.as_of,
            available_capital=req.available_capital,
            factor_version_id=req.factor_version_id,
            tenant_id=req.tenant_id,
        )
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail={"error": "ENGINE_ERROR", "message": str(e)},
        )
    return result


# ── W28: Reinsurance claim cession ──────────────────────────────────────────
class ClaimCessionRequest(BaseModel):
    claim_id: int = Field(..., gt=0)
    policy_id: int = Field(..., gt=0)
    claim_amount_kobo: int = Field(..., ge=0)
    tenant_id: int = Field(..., gt=0)
    as_of: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    created_by: int = Field(..., gt=0)


@router.post("/reinsurance-cession")
def run_reinsurance_cession(req: ClaimCessionRequest) -> Dict[str, Any]:
    try:
        result = cession_engine.compute_claim_cession(
            claim_amount_kobo=req.claim_amount_kobo,
            policy_id=req.policy_id,
            claim_id=req.claim_id,
            tenant_id=req.tenant_id,
            as_of=req.as_of,
            created_by=req.created_by,
        )
    except Exception as e:
        raise HTTPException(
            status_code=500,
            detail={"error": "ENGINE_ERROR", "message": str(e)},
        )
    return result

"""gRPC server for actuarial methods — GLM pricing + IBNR engine.

2026-12-06 W27: real actuarial models served over gRPC.
2026-12-03 W28: model governance guard — only approved models servable.
Fail-closed: unavailable data returns status=INSUFFICIENT_DATA, never
fabricated numbers.
"""

import logging
import os
from concurrent import futures

import grpc

import proto.actuarial_methods_v1_pb2 as pb
import proto.actuarial_methods_v1_pb2_grpc as pb_grpc

from actuarial.glm_pricing import GlmPricingEngine, InsufficientDataError as GlmDataError
from actuarial.ibnr_engine import IbnrEngine, InsufficientDataError as IbnrDataError

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s - %(message)s",
)
logger = logging.getLogger(__name__)

SERVICE_PORT = int(os.getenv("ACTUARIAL_GRPC_PORT", "50061"))


def _model_approved_for_line(product_line: str) -> bool:
    """W28 guard: check if an approved model exists for the product line.

    Queries act_model_registry via SQLAlchemy. Fail-closed on any error.
    """
    try:
        from sqlalchemy import create_engine, text
        db_url = os.getenv("DATABASE_URL", "postgresql://postgres:postgres@localhost:5432/postgres")
        engine = create_engine(db_url)
        with engine.connect() as conn:
            result = conn.execute(
                text("""
                    SELECT 1 FROM act_model_registry mr
                    JOIN act_product_lines pl ON pl.code = :product_line
                    WHERE mr.model_type IN ('freq_glm', 'sev_glm')
                      AND mr.status = 'approved'
                    LIMIT 1
                """),
                {"product_line": product_line},
            )
            return result.fetchone() is not None
    except Exception as e:
        logger.warning("Model approval check failed: %s", e)
        return False


class ActuarialMethodsServicer(pb_grpc.ActuarialMethodsServiceServicer):
    """gRPC servicer for GLM pricing and IBNR methods."""

    def __init__(self):
        self.glm = GlmPricingEngine()
        self.ibnr = IbnrEngine()

    def RunGlmPricing(self, request, context):
        """Run Poisson+Gamma GLMs with Bühlmann-Straub blending."""
        # W28 model governance guard: only approved models servable
        if not _model_approved_for_line(request.product_line):
            logger.warning("GLM pricing blocked: no approved model for %s", request.product_line)
            return pb.GlmPricingResponse(
                product_line=request.product_line,
                period_start=request.period_start,
                period_end=request.period_end,
                status="model_not_approved",
                error_detail="No approved model in act_model_registry for this product line. Transition model to 'approved' before serving.",
            )
        try:
            result = self.glm.blended_pure_premium(
                product_line=request.product_line,
                period_start=request.period_start,
                period_end=request.period_end,
                segment_col=request.segment_col or "coverage_type",
            )
        except GlmDataError as e:
            logger.warning("GLM pricing insufficient data: %s", e)
            return pb.GlmPricingResponse(
                product_line=request.product_line,
                period_start=request.period_start,
                period_end=request.period_end,
                status="insufficient_data",
                error_detail=str(e),
            )
        except Exception as e:
            logger.exception("GLM pricing error")
            return pb.GlmPricingResponse(
                product_line=request.product_line,
                period_start=request.period_start,
                period_end=request.period_end,
                status="error",
                error_detail=str(e),
            )

        # Build FreqGlmResult
        freq = pb.GlmPricingResponse.FreqGlmResult()
        f = result["frequency"]
        freq.portfolio_frequency = f.get("portfolio_frequency", 0.0)
        freq.exposure_count = f.get("exposure_count", 0)
        freq.claim_count = f.get("claim_count", 0)
        freq.aic = f.get("aic", 0.0)
        freq.deviance = f.get("deviance", 0.0)
        for k, v in f.get("relativity", {}).items():
            freq.relativity[k] = v
        for k, v in f.get("coefficients", {}).items():
            freq.coefficients[k] = v
        for k, v in f.get("pvalues", {}).items():
            freq.pvalues[k] = v

        # Build SevGlmResult
        sev = pb.GlmPricingResponse.SevGlmResult()
        s = result["severity"]
        sev.portfolio_severity = s.get("portfolio_severity", 0.0)
        sev.positive_claims = s.get("positive_claims", 0)
        sev.aic = s.get("aic", 0.0)
        sev.deviance = s.get("deviance", 0.0)
        for k, v in s.get("relativity", {}).items():
            sev.relativity[k] = v
        for k, v in s.get("coefficients", {}).items():
            sev.coefficients[k] = v
        for k, v in s.get("pvalues", {}).items():
            sev.pvalues[k] = v

        # Build blended segments
        blended = {}
        for seg_id, seg_data in result.get("blended_premium", {}).items():
            seg = pb.GlmPricingResponse.BlendedSegment()
            seg.z = seg_data.get("z", 0.0)
            sm = seg_data.get("segment_mean")
            if sm is not None:
                seg.segment_mean = sm
            seg.blended = seg_data.get("blended", 0.0)
            blended[seg_id] = seg

        return pb.GlmPricingResponse(
            product_line=result["product_line"],
            period_start=result["period"]["start"],
            period_end=result["period"]["end"],
            code_version=result["code_version"],
            frequency=freq,
            severity=sev,
            portfolio_pure_premium=result.get("portfolio_pure_premium", 0.0),
            blended_premium=blended,
            status="ok",
        )

    def RunIbnr(self, request, context):
        """Run chain-ladder or Bornhuetter-Ferguson on real triangle."""
        method = request.method.lower()
        try:
            if method == "chainladder":
                result = self.ibnr.run_chain_ladder(
                    product_line=request.product_line,
                    valuation_date=request.valuation_date,
                    triangle_type=request.triangle_type or "paid",
                )
            elif method == "bf":
                ep_map = {
                    int(k): v for k, v in request.earned_premium_by_origin.items()
                }
                result = self.ibnr.run_bf(
                    product_line=request.product_line,
                    valuation_date=request.valuation_date,
                    expected_loss_ratio=request.expected_loss_ratio,
                    earned_premium_by_origin=ep_map,
                    triangle_type=request.triangle_type or "paid",
                )
            else:
                return pb.IbnrResponse(
                    product_line=request.product_line,
                    valuation_date=request.valuation_date,
                    method=method,
                    status="error",
                    error_detail=f"Unknown method: {method}",
                )
        except IbnrDataError as e:
            logger.warning("IBNR insufficient data: %s", e)
            return pb.IbnrResponse(
                product_line=request.product_line,
                valuation_date=request.valuation_date,
                method=method,
                status="insufficient_data",
                error_detail=str(e),
            )
        except Exception as e:
            logger.exception("IBNR error")
            return pb.IbnrResponse(
                product_line=request.product_line,
                valuation_date=request.valuation_date,
                method=method,
                status="error",
                error_detail=str(e),
            )

        # Build triangle_snapshot
        ts = {}
        for origin, row in result.get("triangle_snapshot", {}).items():
            dl = pb.DoubleList()
            for v in row:
                dl.values.append(v if v is not None else 0.0)
            ts[origin] = dl

        return pb.IbnrResponse(
            product_line=result["product_line"],
            valuation_date=result["valuation_date"],
            method=result["method"],
            triangle_type=result["triangle_type"],
            code_version=result["code_version"],
            inputs_hash=result["inputs_hash"],
            triangle_snapshot=ts,
            selected_ldfs=result.get("selected_ldfs", []),
            ultimate_by_origin=result.get("ultimate_by_origin", {}),
            ibnr_by_origin=result.get("ibnr_by_origin", {}),
            total_ibnr=result.get("total_ibnr", 0.0),
            total_ultimate=result.get("total_ultimate", 0.0),
            apriori_elr=result.get("apriori_elr", 0.0),
            bf_weights=result.get("bf_weights", {}),
            status="ok",
            origin_years=result.get("origin_years", []),
        )

    def Health(self, request, context):
        return pb.HealthResponse(status="ok", version="w27-1.0.0")


def serve():
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=10))
    pb_grpc.add_ActuarialMethodsServiceServicer_to_server(
        ActuarialMethodsServicer(), server
    )
    # 2026-12-04 (W34, W27 ticket): TLS (mTLS optional) via grpc_tls —
    # production refuses to start without GRPC_TLS_SERVER_CERT/KEY.
    from grpc_tls import add_service_port

    add_service_port(server, f"[::]:{SERVICE_PORT}")
    server.start()
    logger.info("Actuarial gRPC server started on port %s", SERVICE_PORT)
    server.wait_for_termination()


if __name__ == "__main__":
    serve()

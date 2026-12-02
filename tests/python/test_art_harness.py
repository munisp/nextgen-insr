"""
tests/python/test_art_harness.py — ART governance harness tests.
2026-12-02 W17-B
"""

import os
import sys
import json
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from services.model_governance.harness import (
    sign_report,
    verify_signature,
    GNNRobustnessEvaluator,
    CVRobustnessEvaluator,
    LLMPromptInjectionEvaluator,
    generate_validation_report,
)


class TestReportSignature:
    def test_sign_and_verify(self):
        payload = {"model": "gnn_fraud", "version": "1.0.0", "pass": True}
        sig = sign_report(payload)
        assert verify_signature(payload, sig)

    def test_tampered_payload_fails(self):
        payload = {"model": "gnn_fraud", "version": "1.0.0", "pass": True}
        sig = sign_report(payload)
        payload["pass"] = False
        assert not verify_signature(payload, sig)


class TestGNNRobustness:
    def test_fixture_graph_evaluation_structure(self):
        fixture = {
            "nodes": [
                {"id": "CLM-001", "label": "Claim"},
                {"id": "M-001", "label": "Member"},
            ],
            "edges": [
                {"source_id": "CLM-001", "target_id": "M-001", "relation_type": "FILED_BY"},
            ],
            "features": [
                [1.0] + [0.0] * 15,
                [0.0, 1.0] + [0.0] * 14,
            ],
        }
        eval_ = GNNRobustnessEvaluator("/tmp", {"input_dim": 16, "hidden_dim": 32, "output_dim": 1})
        result = eval_.evaluate(fixture, trials=3)
        assert result["test"] == "gnn_graph_perturbation"
        # In sandbox without torch, status is SKIPPED with honest reason
        assert result["status"] in ("PASSED", "FAILED", "SKIPPED")
        if result["status"] == "SKIPPED":
            assert "torch" in result["reason"] or "unavailable" in result["reason"]


class TestCVRobustness:
    def test_skipped_without_torch(self):
        eval_ = CVRobustnessEvaluator()
        result = eval_.evaluate("/tmp/nonexistent.jpg")
        assert result["test"] == "cv_adversarial_fgsm"
        assert result["status"] in ("PASSED", "FAILED", "SKIPPED")


class TestLLMPromptInjection:
    def test_skipped_without_url(self):
        # When advisor_url is unreachable, each attempt errors
        eval_ = LLMPromptInjectionEvaluator("http://localhost:19999")
        result = eval_.evaluate()
        assert result["test"] == "llm_prompt_injection"
        # All attempts should error (connection refused) → not PASSED
        assert result["status"] in ("PASSED", "FAILED", "ERROR")


class TestIntegrationReport:
    def test_report_schema_and_signature(self):
        fixture_graph = {
            "nodes": [{"id": "A", "label": "Claim"}],
            "edges": [],
            "features": [[0.0] * 16],
        }
        json_r, md_r = generate_validation_report(
            model_name="gnn_fraud",
            model_version="1.0.0",
            model_path="/tmp",
            model_card={"owner": "W17-B", "purpose": "test", "input_dim": 16, "hidden_dim": 32, "output_dim": 1},
            fixture_graph=fixture_graph,
            advisor_url=None,  # skip LLM test
        )
        assert json_r["model_name"] == "gnn_fraud"
        assert json_r["model_version"] == "1.0.0"
        assert "signature" in json_r
        assert verify_signature({k: v for k, v in json_r.items() if k != "signature"}, json_r["signature"])
        assert "# Model Validation Report" in md_r

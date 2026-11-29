"""Pytest fixtures for ai-ml-platform generator/model tests (W2-B, 2026-11-30)."""

import sys
from pathlib import Path

import pytest

PLATFORM_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PLATFORM_ROOT))

from data_generation import synthetic_insurance_data as sid  # noqa: E402


@pytest.fixture(scope="session")
def fraud_df():
    return sid.generate_fraud_dataset(12_000, seed=42)


@pytest.fixture(scope="session")
def churn_df():
    return sid.generate_churn_dataset(10_000, seed=43)


@pytest.fixture(scope="session")
def credit_df():
    return sid.generate_credit_dataset(10_000, seed=45)

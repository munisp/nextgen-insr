"""Env-config tests for T-W2A-2 (2026-11-30, W2-C).

IngestionConfig.from_env() / PipelineConfig.from_env() must wire the CT
pipeline to the platform database from the environment with the documented
precedence: PG_HOST/… (compose) > libpq PGHOST/… > DATABASE_URL > localhost
dev defaults. No mocks — these tests set real environment variables and read
the real config objects.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

PLATFORM_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PLATFORM_ROOT))

from continuous_training.data_ingestion import IngestionConfig  # noqa: E402
from continuous_training.pipeline import PipelineConfig  # noqa: E402

PG_VARS = [
    "PG_HOST", "PG_PORT", "PG_USER", "PG_PASSWORD", "PG_DATABASE",
    "PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE",
    "DATABASE_URL",
]


@pytest.fixture(autouse=True)
def clean_pg_env(monkeypatch):
    for var in PG_VARS:
        monkeypatch.delenv(var, raising=False)
    yield


class TestIngestionConfigFromEnv:
    def test_defaults_are_localhost_dev(self):
        cfg = IngestionConfig.from_env()
        assert cfg.pg_host == "localhost"
        assert cfg.pg_port == 5432
        assert cfg.pg_user == "insuretech"
        assert cfg.pg_database == "insuretech"

    def test_compose_pg_vars_win(self, monkeypatch):
        monkeypatch.setenv("PG_HOST", "postgres")
        monkeypatch.setenv("PG_PORT", "5433")
        monkeypatch.setenv("PG_USER", "insureportal")
        monkeypatch.setenv("PG_PASSWORD", "s3cret")
        monkeypatch.setenv("PG_DATABASE", "insureportal")
        cfg = IngestionConfig.from_env()
        assert cfg.pg_host == "postgres"
        assert cfg.pg_port == 5433
        assert cfg.pg_user == "insureportal"
        assert cfg.pg_password == "s3cret"
        assert cfg.pg_database == "insureportal"

    def test_libpq_fallback(self, monkeypatch):
        monkeypatch.setenv("PGHOST", "libpq-host")
        monkeypatch.setenv("PGPORT", "5544")
        monkeypatch.setenv("PGUSER", "libpq-user")
        monkeypatch.setenv("PGPASSWORD", "libpq-pass")
        monkeypatch.setenv("PGDATABASE", "libpqdb")
        cfg = IngestionConfig.from_env()
        assert cfg.pg_host == "libpq-host"
        assert cfg.pg_port == 5544
        assert cfg.pg_user == "libpq-user"
        assert cfg.pg_password == "libpq-pass"
        assert cfg.pg_database == "libpqdb"

    def test_pg_host_beats_pghost(self, monkeypatch):
        monkeypatch.setenv("PGHOST", "libpq-host")
        monkeypatch.setenv("PG_HOST", "compose-host")
        assert IngestionConfig.from_env().pg_host == "compose-host"

    def test_database_url_lowest_precedence(self, monkeypatch):
        monkeypatch.setenv(
            "DATABASE_URL", "postgresql://dsnuser:dsnpass@dsn-host:5599/dsndb"
        )
        cfg = IngestionConfig.from_env()
        assert (cfg.pg_host, cfg.pg_port, cfg.pg_user, cfg.pg_password, cfg.pg_database) == (
            "dsn-host", 5599, "dsnuser", "dsnpass", "dsndb",
        )
        monkeypatch.setenv("PG_HOST", "explicit")
        assert IngestionConfig.from_env().pg_host == "explicit"

    def test_keyword_overrides_win(self, monkeypatch):
        monkeypatch.setenv("PG_HOST", "env-host")
        cfg = IngestionConfig.from_env(pg_host="override-host")
        assert cfg.pg_host == "override-host"


class TestPipelineConfigFromEnv:
    def test_pg_fields_carried(self, monkeypatch):
        monkeypatch.setenv("PG_HOST", "postgres")
        monkeypatch.setenv("PG_PORT", "5432")
        monkeypatch.setenv("PG_USER", "insureportal")
        monkeypatch.setenv("PG_PASSWORD", "pw")
        monkeypatch.setenv("PG_DATABASE", "insureportal")
        cfg = PipelineConfig.from_env()
        assert cfg.pg_host == "postgres"
        assert cfg.pg_port == 5432
        assert cfg.pg_user == "insureportal"
        assert cfg.pg_password == "pw"
        assert cfg.pg_database == "insureportal"

    def test_pipeline_passes_pg_to_ingester(self, monkeypatch):
        """The pipeline's ingester must actually receive the env PG config
        (this is the wiring the ai-ml-ct container depends on)."""
        monkeypatch.setenv("PG_HOST", "platform-pg")
        from continuous_training.pipeline import ContinuousTrainingPipeline

        pipeline = ContinuousTrainingPipeline(PipelineConfig.from_env())
        assert pipeline.ingester.config.pg_host == "platform-pg"

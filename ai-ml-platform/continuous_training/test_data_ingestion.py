"""
2026-11-29 (W1-S): regression tests for the CT ingestion source-mislabel fix
(ml-audit §3 "Integrity caveat" / gap-list #4b-c).

Pins the honest-labeling contract of continuous_training/data_ingestion.py:

  - PostgreSQL read fails and the lakehouse fallback is used →
    source == "lakehouse/<feature_set>" (NEVER "postgresql/..."),
    synthetic is True, fallback_reason carries the original failure, a loud
    WARNING is logged, and the persisted platform watermark is NOT advanced
    (the synthetic timeline must not move the live-read cursor).
  - PostgreSQL read succeeds → source == "postgresql/<table>", synthetic is
    False, and the watermark advances to a real ISO-8601 timestamp (never a
    raw epoch float).
  - _to_iso_watermark normalizes epochs / Timestamps / datetimes to ISO-8601.

The fallback path is exercised for real against a genuinely unreachable
PostgreSQL. 2026-11-30 (W2-A fix-cycle R1): the failure mode is
environment-dependent — without psycopg2 installed it is a genuine
ImportError; with psycopg2 installed (the shipped ai-ml-platform image and
dep-complete CI, per the W2-A dependency declarations) it is a genuine
OperationalError: connection refused. Both are real failures; the test
asserts the honest-labeling contract in either environment (see the
TestSyntheticFallbackLabeling docstring). The success path substitutes the
psycopg2 module and pd.read_sql at the import boundary (test harness only —
production code is unmodified).

Runnable with plain `python -m pytest` or `python -m unittest`.
"""

from __future__ import annotations

import json
import logging
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

import pandas as pd

# 2026-11-29 (W1-S): force the lazy arrow-extension registration ONCE, up
# front. pandas registers its pyarrow extension types at the first parquet
# I/O; under `python -m unittest` the mock.patch.dict(sys.modules) window in
# the PostgreSQL-success test snapshots sys.modules BEFORE that lazy import
# and evicts it on exit, so the next parquet write re-imports the module and
# pyarrow raises "type extension with name pandas.period already defined"
# (pytest's import order happens to avoid this).
import pyarrow  # noqa: F401
import pandas.core.arrays.arrow.extension_types  # noqa: F401

from continuous_training.data_ingestion import (
    IngestionConfig,
    PlatformDataIngester,
    _to_iso_watermark,
)


def _make_ingester(tmp: Path) -> PlatformDataIngester:
    return PlatformDataIngester(
        IngestionConfig(
            lakehouse_dir=str(tmp / "lakehouse_store"),
            watermark_dir=str(tmp / "watermarks"),
        )
    )


class TestSyntheticFallbackLabeling(unittest.TestCase):
    """PostgreSQL unreachable (for ANY reason) → honest synthetic label.

    2026-11-30 (W2-A fix-cycle R1): this class previously assumed the ONLY
    way the live read can fail is `import psycopg2` raising ImportError
    (driver absent). W2-A correctly declares psycopg2-binary as a runtime
    dependency (it was already imported by data_ingestion.py), so in the
    shipped image / dep-complete CI the driver is PRESENT and the real
    failure is `psycopg2.OperationalError: connection refused` — the old
    `assertIn("psycopg2", fallback_reason)` was environment-fragile.

    The contract pinned here is env-robust and no weaker: when the live
    PostgreSQL read fails for any reason, ingestion MUST fall back to the
    lakehouse AND label it honestly — synthetic=True, source never claims
    postgresql, and fallback_reason carries the REAL exception identity
    ("<ExceptionClass>: <message>"). The per-env expected exception is
    derived deterministically from driver availability (stronger than a
    substring union: each environment must produce its own honest reason).
    """

    def test_fallback_labels_lakehouse_not_postgresql(self):
        import importlib.util

        driver_present = importlib.util.find_spec("psycopg2") is not None

        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            feature_dir = tmp / "lakehouse_store" / "fraud_features"
            feature_dir.mkdir(parents=True)
            pd.DataFrame(
                {"id": [1, 2], "is_fraud": [0, 1], "created_at": ["2026-01-01", "2026-01-02"]}
            ).to_parquet(feature_dir / "part-0.parquet", index=False)

            ingester = _make_ingester(tmp)
            with self.assertLogs("continuous_training.data_ingestion", level="WARNING") as logs:
                result = ingester.ingest_fraud_signals(tmp / "out")

            # The mislabel from run_1779711991 must be impossible now.
            self.assertEqual(result.source, "lakehouse/fraud_features")
            self.assertNotIn("postgresql", result.source)
            self.assertTrue(result.synthetic)
            self.assertIsNotNone(result.fallback_reason)
            # 2026-11-30 (W2-A R1): fallback_reason must carry the REAL
            # failure — non-empty, formatted "<ExceptionClass>: <message>",
            # and matching this environment's deterministic failure mode.
            reason = result.fallback_reason.strip()
            self.assertTrue(reason, "fallback_reason must be non-empty")
            self.assertRegex(
                reason,
                r"^[A-Za-z_][\w.]*(Error|Exception|Timeout|Interrupt)\b",
                "fallback_reason must carry the real exception class name",
            )
            if driver_present:
                # Driver loaded but no server is listening in the test env.
                self.assertIn("OperationalError", reason)
            else:
                # Driver import itself failed — the module name is honest here.
                self.assertIn("psycopg2", reason)
            self.assertEqual(result.n_rows, 2)
            self.assertTrue(any("SYNTHETIC" in m for m in logs.output))
            self.assertTrue(any("FALLBACK" in m for m in logs.output))

            # The persisted watermark must NOT advance on a fallback run —
            # it gates the next live PostgreSQL WHERE clause. (Nothing at all
            # is persisted when there is no live read — the file may not exist.)
            self.assertEqual(result.watermark, "1970-01-01T00:00:00Z")
            wm_file = tmp / "watermarks" / "watermarks.json"
            if wm_file.exists():
                with open(wm_file) as f:
                    persisted = json.load(f)
                self.assertNotIn("fraud", persisted)

            # The ingested parquet is still written (fallback data is usable —
            # it is just honestly labelled).
            self.assertTrue(list((tmp / "out").glob("fraud_ingested_*.parquet")))

    def test_fallback_without_lakehouse_returns_empty_honestly(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ingester = _make_ingester(tmp)
            with self.assertLogs("continuous_training.data_ingestion", level="WARNING"):
                result = ingester.ingest_claims_data(tmp / "out")
            self.assertEqual(result.source, "lakehouse/claims_features")
            self.assertTrue(result.synthetic)
            self.assertEqual(result.n_rows, 0)
            self.assertEqual(result.columns, [])

    def test_ingest_all_prints_synthetic_banner(self):
        import io
        from contextlib import redirect_stdout

        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ingester = _make_ingester(tmp)
            buf = io.StringIO()
            with redirect_stdout(buf):
                results = ingester.ingest_all(tmp / "out")
            out = buf.getvalue()
            self.assertEqual(len(results), 4)
            self.assertTrue(all(r.synthetic for r in results))
            self.assertIn("SYNTHETIC-FALLBACK", out)
            self.assertNotIn("from postgresql/", out)


class TestPostgresqlSuccessLabeling(unittest.TestCase):
    """Live read → postgresql label + real ISO watermark advance."""

    def test_success_labels_postgresql_and_advances_iso_watermark(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ingester = _make_ingester(tmp)

            fake_psycopg2 = types.ModuleType("psycopg2")
            fake_psycopg2.connect = lambda **kwargs: types.SimpleNamespace(close=lambda: None)  # noqa: E731

            df = pd.DataFrame(
                {
                    "id": [1, 2],
                    "is_fraud": [0, 1],
                    "created_at": pd.to_datetime(
                        ["2026-02-01T10:00:00", "2026-02-02T11:30:00"]
                    ),
                }
            )
            with mock.patch.dict(sys.modules, {"psycopg2": fake_psycopg2}):
                with mock.patch("pandas.read_sql", return_value=df):
                    result = ingester.ingest_fraud_signals(tmp / "out")

            self.assertEqual(result.source, "postgresql/fraud_assessments")
            self.assertFalse(result.synthetic)
            self.assertIsNone(result.fallback_reason)
            self.assertEqual(result.n_rows, 2)

            # Real ISO-8601 watermark from the last row — never an epoch float.
            self.assertIn("2026-02-02T11:30:00", result.watermark)
            self.assertNotRegex(result.watermark, r"^\d+(\.\d+)?$")
            with open(tmp / "watermarks" / "watermarks.json") as f:
                persisted = json.load(f)
            self.assertEqual(persisted["fraud"], result.watermark)

            # A subsequent run uses the advanced watermark in its SQL.
            captured = {}

            def capture_sql(query, conn):
                captured["query"] = query
                return df.iloc[0:0]  # nothing new

            with mock.patch.dict(sys.modules, {"psycopg2": fake_psycopg2}):
                with mock.patch("pandas.read_sql", side_effect=capture_sql):
                    second = ingester.ingest_fraud_signals(tmp / "out")
            self.assertIn("2026-02-02T11:30:00", captured["query"])
            self.assertEqual(second.n_rows, 0)
            # Empty live read: label stays honest, watermark unchanged.
            self.assertEqual(second.source, "postgresql/fraud_assessments")
            self.assertFalse(second.synthetic)
            self.assertEqual(second.watermark, result.watermark)


class TestWatermarkNormalization(unittest.TestCase):
    def test_epoch_float_becomes_iso(self):
        iso = _to_iso_watermark(1779711991.123)
        self.assertIn("2026-", iso)
        self.assertNotRegex(iso, r"^\d+(\.\d+)?$")

    def test_pandas_timestamp_becomes_iso(self):
        iso = _to_iso_watermark(pd.Timestamp("2026-03-04 05:06:07"))
        self.assertIn("2026-03-04T05:06:07", iso)

    def test_string_passes_through(self):
        self.assertEqual(
            _to_iso_watermark("2026-01-01 00:00:00"), "2026-01-01 00:00:00"
        )


if __name__ == "__main__":
    unittest.main()

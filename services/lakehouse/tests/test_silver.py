"""Silver conformer tests: SCD merge correctness on fixture events."""
# 2026-12-02 W17-A

from datetime import datetime, timezone

import pandas as pd
import pytest

from lakehouse.silver import _scd_merge


def test_scd_merge_closes_old_version(tmp_path):
    path = str(tmp_path / "silver_policy")
    old = pd.DataFrame([{
        "policy_no": "POL-001", "customer_id": "CUST-001", "product_type": "motor",
        "premium": 1000.0, "currency": "NGN", "effective_date": datetime(2024, 1, 1).date(),
        "expiry_date": datetime(2025, 1, 1).date(), "status": "active",
        "event_timestamp": datetime(2024, 1, 1, tzinfo=timezone.utc),
        "scd_valid_from": datetime(2024, 1, 1, tzinfo=timezone.utc),
        "scd_valid_to": pd.Timestamp("9999-12-31", tz="UTC"), "scd_is_current": True,
    }])
    write_deltalake = pytest.importorskip("deltalake").write_deltalake
    write_deltalake(path, old, mode="overwrite", storage_options={})
    new = pd.DataFrame([{
        "policy_no": "POL-001", "customer_id": "CUST-001", "product_type": "motor",
        "premium": 1200.0, "currency": "NGN", "effective_date": datetime(2024, 1, 1).date(),
        "expiry_date": datetime(2025, 1, 1).date(), "status": "endorsed",
        "event_timestamp": datetime(2024, 6, 1, tzinfo=timezone.utc),
    }])
    written = _scd_merge(new, path, {}, ["policy_no"], None)
    assert written == 1
    from deltalake import DeltaTable
    dt = DeltaTable(path).to_pandas()
    currents = dt[dt["scd_is_current"] == True]
    assert len(currents) == 1
    assert currents.iloc[0]["status"] == "endorsed"
    assert currents.iloc[0]["premium"] == 1200.0
    assert len(dt[dt["scd_is_current"] == False]) >= 1

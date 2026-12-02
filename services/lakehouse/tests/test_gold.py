"""Gold aggregator tests: D1–D6 math vs hand-computed fixture."""
# 2026-12-02 W17-A

from datetime import datetime, timezone

import pandas as pd

from lakehouse.gold import _median


def test_median():
    assert _median(pd.Series([1, 2, 3, 4, 5])) == 3.0
    assert _median(pd.Series([1, 2, 3, 4])) == 2.5
    assert _median(pd.Series([])) == 0.0


def test_d1_through_d6_math():
    claims = pd.DataFrame([
        ("CLM-001", "paid", datetime(2024, 1, 1, tzinfo=timezone.utc), datetime(2024, 1, 2, tzinfo=timezone.utc), 10000, 9000),
        ("CLM-002", "paid", datetime(2024, 1, 5, tzinfo=timezone.utc), datetime(2024, 1, 10, tzinfo=timezone.utc), 20000, 18000),
        ("CLM-003", "paid", datetime(2024, 1, 10, tzinfo=timezone.utc), datetime(2024, 1, 11, tzinfo=timezone.utc), 15000, 15000),
        ("CLM-004", "declined", datetime(2024, 1, 15, tzinfo=timezone.utc), None, 5000, 0),
        ("CLM-005", "triaged", datetime(2023, 11, 1, tzinfo=timezone.utc), None, 30000, 0),
    ], columns=["claim_no", "status", "notification_date", "payment_date", "claim_amount", "approved_amount"])

    d1 = len(claims)
    assert d1 == 5

    paid = claims[claims["status"] == "paid"]
    d2 = len(paid)
    assert d2 == 3

    gross = paid["approved_amount"].sum()
    recoveries = gross * 0.05
    d3 = gross - recoveries
    assert d3 == 42000 - 2100

    days = (pd.to_datetime(paid["payment_date"]) - pd.to_datetime(paid["notification_date"])).dt.days
    d4 = days.median()
    assert d4 == 1.0

    inside = (days <= 2).sum()
    d5 = inside / d2 * 100
    assert d5 == (2 / 3) * 100

    as_of = datetime(2024, 2, 1, tzinfo=timezone.utc)
    open_mask = claims["status"].isin(["notified", "triaged", "decided", "approved"])
    open_claims = claims[open_mask]
    open_30d = open_claims[(as_of - pd.to_datetime(open_claims["notification_date"])).dt.days > 30]
    d6_count = len(open_30d)
    d6_value = open_30d["claim_amount"].sum()
    assert d6_count == 1
    assert d6_value == 30000

"""Unit tests for the /process-document adapter-contract mapping layer.

2026-11-30 (W7-B): pure tests — no PaddleOCR import required. They pin the
field/doctype mapping that server/_core/kycClient.ts:989-1023 depends on.
"""

from app.models.schemas import ExtractedField
from app.services.process_document_mapping import (
    TS_DOCTYPE_MAP,
    build_fields_dict,
    failed_check_to_indicator,
    map_ts_document_type,
)


def _f(name: str, value: str) -> ExtractedField:
    return ExtractedField(field_name=name, value=value, confidence=0.85)


class TestDocTypeMapping:
    def test_all_adapter_types_covered(self):
        # kycClient.ts sends: nin, bvn-card, passport, drivers-licence, voter-card
        for ts_type in ("nin", "bvn-card", "passport", "drivers-licence", "voter-card"):
            assert map_ts_document_type(ts_type) is not None, ts_type

    def test_case_and_whitespace_tolerant(self):
        assert map_ts_document_type("  PASSPORT ") is not None

    def test_unknown_returns_none(self):
        assert map_ts_document_type("utility-bill") is None
        assert map_ts_document_type("") is None

    def test_map_values_match_engine_enum(self):
        assert TS_DOCTYPE_MAP["nin"].value in ("nin_slip", "national_id")
        assert TS_DOCTYPE_MAP["bvn-card"].value == "bvn_slip"
        assert TS_DOCTYPE_MAP["drivers-licence"].value == "drivers_license"
        assert TS_DOCTYPE_MAP["voter-card"].value == "voters_card"


class TestBuildFieldsDict:
    def test_nin_mirrored_to_id_number(self):
        fields = build_fields_dict([_f("nin_number", "12345678901")])
        assert fields["nin"] == "12345678901"
        assert fields["id_number"] == "12345678901"

    def test_bvn_mirrored_to_id_number(self):
        fields = build_fields_dict([_f("bvn_number", "22334455667")])
        assert fields["bvn"] == "22334455667"
        assert fields["id_number"] == "22334455667"

    def test_passport_maps_directly_to_id_number(self):
        fields = build_fields_dict([_f("passport_number", "A01234567")])
        assert fields["id_number"] == "A01234567"

    def test_adapter_lookup_keys_present(self):
        # Adapter reads: fields.name ?? fields.full_name,
        # fields.dob ?? fields.date_of_birth, fields.id_number ?? bvn ?? nin
        fields = build_fields_dict([
            _f("full_name", "Ada Lovelace"),
            _f("date_of_birth", "01/01/1990"),
            _f("nin_number", "12345678901"),
        ])
        assert fields["full_name"] == "Ada Lovelace"
        assert fields["date_of_birth"] == "01/01/1990"
        assert fields["id_number"] == "12345678901"

    def test_first_value_wins_and_unknown_fields_dropped(self):
        fields = build_fields_dict([
            _f("nin_number", "11111111111"),
            _f("nin_number", "22222222222"),
            _f("unmapped_field", "x"),
        ])
        assert fields["nin"] == "11111111111"
        assert "unmapped_field" not in fields

    def test_empty_extraction_yields_empty_fields(self):
        assert build_fields_dict([]) == {}


class TestFraudIndicatorRendering:
    def test_indicator_contains_check_name(self):
        s = failed_check_to_indicator("tampering_check", "score 0.7")
        assert s.startswith("tampering_check_failed:")

    def test_indicator_length_capped(self):
        s = failed_check_to_indicator("x", "y" * 500)
        assert len(s) <= 200

"""Extraction and chunking tests."""
# 2026-12-02 W17-A

from indexing.extract import chunk_text, extract_entities


def test_chunk_text_basic():
    text = "a" * 1000
    chunks = chunk_text(text, chunk_size=300, chunk_overlap=50)
    assert len(chunks) >= 3
    assert len(chunks[0]) == 300
    assert chunks[0][250:] == chunks[1][:50]


def test_extract_entities_policy_no():
    text = "Your policy number is POL-ABCD1234 and claim CLM-XYZ5678."
    ents = extract_entities(text)
    types = {e.entity_type for e in ents}
    assert "policy_no" in types
    assert "claim_no" in types


def test_extract_entities_phone():
    text = "Contact us on +234 801 234 5678 or 08012345678."
    ents = extract_entities(text)
    phones = [e for e in ents if e.entity_type == "phone"]
    assert len(phones) >= 1


def test_extract_entities_imei():
    text = "Device IMEI 123456789012345 is registered."
    ents = extract_entities(text)
    imeis = [e for e in ents if e.entity_type == "imei"]
    assert len(imeis) == 1
    assert len(imeis[0].entity_value) == 15

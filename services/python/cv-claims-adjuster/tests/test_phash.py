"""tests/test_phash.py — 2026-12-02 W15

Perceptual hash duplicate detection tests using real PIL images.
"""

import base64
import io

import pytest
from PIL import Image

try:
    import imagehash
    PHASH_AVAILABLE = True
except ImportError:
    PHASH_AVAILABLE = False


def _make_image(color: tuple[int, int, int], size: tuple[int, int] = (256, 256)) -> bytes:
    """Generate a real JPEG image with the given RGB color."""
    img = Image.new("RGB", size, color)
    buf = io.BytesIO()
    img.save(buf, format="JPEG")
    return buf.getvalue()


def _compute_phash(image_bytes: bytes) -> str:
    """Compute dHash (same logic as main.py)."""
    img = Image.open(io.BytesIO(image_bytes))
    img = img.convert("L")
    h = imagehash.dhash(img)
    return str(h)


def _hamming_distance(a: str, b: str) -> int:
    if len(a) != len(b):
        return 64
    return sum(c1 != c2 for c1, c2 in zip(a, b))


@pytest.mark.skipif(not PHASH_AVAILABLE, reason="imagehash not installed")
class TestPhashDuplicateDetection:
    def test_identical_images_have_zero_distance(self):
        img_bytes = _make_image((255, 0, 0))
        h1 = _compute_phash(img_bytes)
        h2 = _compute_phash(img_bytes)
        assert h1 == h2
        assert _hamming_distance(h1, h2) == 0

    def test_different_images_have_high_distance(self):
        # dHash is edge-based; solid colors have identical structure.
        # Use images with actual structural differences.
        img1 = Image.new("RGB", (256, 256), (255, 255, 255))
        img2 = Image.new("RGB", (256, 256), (0, 0, 0))
        # Draw different shapes to create structural differences.
        from PIL import ImageDraw
        draw1 = ImageDraw.Draw(img1)
        draw1.rectangle([0, 0, 128, 128], fill=(0, 0, 0))
        draw2 = ImageDraw.Draw(img2)
        draw2.rectangle([128, 128, 256, 256], fill=(255, 255, 255))

        buf1 = io.BytesIO()
        img1.save(buf1, format="JPEG")
        buf2 = io.BytesIO()
        img2.save(buf2, format="JPEG")

        h1 = _compute_phash(buf1.getvalue())
        h2 = _compute_phash(buf2.getvalue())
        dist = _hamming_distance(h1, h2)
        assert dist > 5, f"Expected high distance, got {dist}"

    def test_near_duplicate_has_small_distance(self):
        """Slightly cropped/resized version of same image should have low distance."""
        original = Image.new("RGB", (256, 256), (128, 128, 128))
        resized = original.resize((240, 240))

        buf_orig = io.BytesIO()
        original.save(buf_orig, format="JPEG")

        buf_resized = io.BytesIO()
        resized.save(buf_resized, format="JPEG")

        h1 = _compute_phash(buf_orig.getvalue())
        h2 = _compute_phash(buf_resized.getvalue())
        dist = _hamming_distance(h1, h2)
        assert dist <= 5, f"Expected near-duplicate distance <=5, got {dist}"

    def test_phash_store_finds_match(self):
        """Simulate the in-memory phash store matching logic."""
        img_bytes = _make_image((0, 255, 0))
        phash = _compute_phash(img_bytes)

        store: dict[str, list[dict]] = {}
        store.setdefault(phash, []).append({"claim_id": 1, "doc_id": 10})

        # Recompute hash for the same image and lookup.
        h2 = _compute_phash(img_bytes)
        matches = []
        for stored_hash, entries in store.items():
            dist = _hamming_distance(h2, stored_hash)
            if dist <= 5:
                for entry in entries:
                    matches.append({"claimId": entry["claim_id"], "docId": entry["doc_id"], "hammingDistance": dist})

        assert len(matches) == 1
        assert matches[0]["claimId"] == 1
        assert matches[0]["hammingDistance"] == 0

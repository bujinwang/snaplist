"""E2-T1 tests for the silhouette quad estimate and the contact shadow.

`test_rectify_geometry.py` pins the homography arithmetic and `test_rectify_pixels.py` pins the
decode → warp → composite chain. This file covers the two pieces that replaced the v1 shortcuts
in `rectify.py`:

* `estimate_quad()` on synthetic shapes whose true corners are known, including the fallback
  rule for degenerate masks;
* the contact shadow, checked by running the stage with `contact_shadow=False` and comparing.

All fixtures are synthetic (E0-T1's no-synthetic rule governs `evals/golden/`, not unit tests).
"""

from __future__ import annotations

import io
import math
import socket
from collections.abc import Iterator

import numpy as np
import pytest
from PIL import Image, ImageDraw

from packages.vision.rectify import (
    BACKDROP_RGB,
    canonical_size,
    determinant,
    estimate_quad,
    homography_for_quad,
    rectify,
)
from packages.vision.types import StageMeta

GARMENT_RGB = (168, 42, 90)


@pytest.fixture(autouse=True)
def _no_sockets(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    def _trap(*args: object, **kwargs: object) -> None:
        raise AssertionError("rectify() attempted a network call")

    monkeypatch.setattr(socket, "socket", _trap)
    monkeypatch.setattr(socket, "create_connection", _trap)
    yield


def png(array: np.ndarray) -> bytes:
    buffer = io.BytesIO()
    Image.fromarray(array).save(buffer, format="PNG")
    return buffer.getvalue()


def polygon_alpha(size: tuple[int, int], corners: list[tuple[float, float]]) -> np.ndarray:
    """A hard-edged alpha mask of the given polygon, `size` as Pillow's `(width, height)`."""
    image = Image.new("L", size, 0)
    ImageDraw.Draw(image).polygon(corners, fill=255)
    return np.asarray(image, dtype=np.uint8)


def photo_with_alpha(alpha: np.ndarray) -> np.ndarray:
    photo = np.full((*alpha.shape, 3), BACKDROP_RGB, dtype=np.uint8)
    photo[alpha > 0] = GARMENT_RGB
    return photo


def mean_nearest_error(estimated, true) -> float:
    """Mean distance from each estimated corner to its nearest true corner.

    Order-independent on purpose: the test is about *corner locations*, and a rotated quad has no
    intrinsically meaningful TL/TR/BR/BL in the photograph's frame.
    """
    return float(
        np.mean([min(math.dist(point, corner) for corner in true) for point in estimated])
    )


def bbox_quad(alpha: np.ndarray):
    ys, xs = np.nonzero(alpha > 0)
    left, right = float(xs.min()), float(xs.max())
    top, bottom = float(ys.min()), float(ys.max())
    return ((left, top), (right, top), (right, bottom), (left, bottom))


# ------------------------------------------------------------------- quad: known synthetic shapes


def rotated_rectangle_corners(
    centre: tuple[float, float],
    width: float,
    height: float,
    angle_deg: float,
) -> list[tuple[float, float]]:
    theta = math.radians(angle_deg)
    ux, uy = math.cos(theta), math.sin(theta)
    vx, vy = -math.sin(theta), math.cos(theta)
    cx, cy = centre
    corners = []
    for su, sv in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
        corners.append((cx + su * width / 2 * ux + sv * height / 2 * vx,
                        cy + su * width / 2 * uy + sv * height / 2 * vy))
    return corners


def test_quad_estimate_recovers_a_rotated_rectangle() -> None:
    true_corners = rotated_rectangle_corners((150.0, 150.0), 100.0, 60.0, 25.0)
    alpha = polygon_alpha((300, 300), true_corners)

    quad, source, fallback = estimate_quad(alpha)
    assert source == "alpha_quad"
    assert fallback is None

    estimated_error = mean_nearest_error(quad, true_corners)
    aabb_error = mean_nearest_error(bbox_quad(alpha), true_corners)
    assert estimated_error < 3.0, f"rotated-rectangle corners off by {estimated_error:.2f} px"
    assert estimated_error < 0.25 * aabb_error, (
        f"quad ({estimated_error:.2f} px) is not materially better than the AABB "
        f"({aabb_error:.2f} px)"
    )


def test_quad_estimate_recovers_a_trapezoid() -> None:
    true_corners = [(80.0, 60.0), (220.0, 60.0), (190.0, 240.0), (110.0, 240.0)]
    alpha = polygon_alpha((300, 300), true_corners)

    quad, source, fallback = estimate_quad(alpha)
    assert source == "alpha_quad"
    assert fallback is None

    estimated_error = mean_nearest_error(quad, true_corners)
    aabb_error = mean_nearest_error(bbox_quad(alpha), true_corners)
    assert estimated_error < 3.0, f"trapezoid corners off by {estimated_error:.2f} px"
    assert estimated_error < 0.25 * aabb_error, (
        f"quad ({estimated_error:.2f} px) is not materially better than the AABB "
        f"({aabb_error:.2f} px)"
    )


def test_quad_estimate_on_a_solid_rectangle_is_exactly_its_bbox() -> None:
    alpha = np.zeros((120, 160), dtype=np.uint8)
    alpha[20:90, 30:130] = 255

    quad, source, fallback = estimate_quad(alpha)
    assert source == "alpha_quad"
    assert fallback is None
    expected = bbox_quad(alpha)
    for got, want in zip(quad, expected, strict=True):
        assert got == pytest.approx(want, abs=1e-9)


def test_the_estimated_quad_never_mirrors_the_garment() -> None:
    true_corners = rotated_rectangle_corners((150.0, 150.0), 100.0, 60.0, 25.0)
    quad, _, _ = estimate_quad(polygon_alpha((300, 300), true_corners))
    matrix, _, _ = homography_for_quad(quad, "top")
    assert determinant(matrix) > 0.0, "the quad winding is opposite to target_rect (a mirror)"


# ------------------------------------------------------------------------ quad: fallback rule


def test_a_too_small_mask_falls_back_to_the_bbox_and_says_so() -> None:
    alpha = np.zeros((50, 50), dtype=np.uint8)
    alpha[20:23, 20:23] = 255  # 9 pixels, below QUAD_MIN_PIXELS

    quad, source, fallback = estimate_quad(alpha)
    assert source == "alpha_bbox"
    assert fallback is not None and "bounding box" in fallback
    assert quad == bbox_quad(alpha)


def test_a_collinear_mask_falls_back_to_the_bbox_and_says_so() -> None:
    alpha = np.zeros((80, 80), dtype=np.uint8)
    for offset in range(50):
        alpha[10 + offset, 10 + offset] = 255  # 50 in one diagonal line: no area, no corners

    quad, source, fallback = estimate_quad(alpha)
    assert source == "alpha_bbox"
    assert fallback is not None and "bounding box" in fallback
    assert quad == bbox_quad(alpha)


def test_meta_records_the_fallback_reason() -> None:
    alpha = np.zeros((40, 40), dtype=np.uint8)
    alpha[18:21, 18:21] = 255
    result = rectify(png(photo_with_alpha(alpha)), png(alpha), "top")
    assert result.meta.notes["quad_source"] == "alpha_bbox"
    assert "bounding box" in result.meta.notes["quad_fallback"]


def test_a_non_quadrilateral_silhouette_falls_back_to_the_bbox() -> None:
    """A plus/T shape is broadly convex but fills only ~half of its hull; the bbox is honest."""
    alpha = np.zeros((120, 160), dtype=np.uint8)
    alpha[10:40, 10:150] = 255  # wide bar
    alpha[10:110, 70:90] = 255  # central stem
    _, source, fallback = estimate_quad(alpha)
    assert source == "alpha_bbox"
    assert fallback is not None and "not a quadrilateral" in fallback


# ---------------------------------------------------------------- quad: through the full stage


def test_rectify_reports_the_alpha_quad_on_a_rotated_garment() -> None:
    true_corners = rotated_rectangle_corners((150.0, 150.0), 100.0, 60.0, 25.0)
    alpha = polygon_alpha((300, 300), true_corners)
    result = rectify(png(photo_with_alpha(alpha)), png(alpha), "top")

    assert result.meta.notes["quad_source"] == "alpha_quad"
    assert "quad_fallback" not in result.meta.notes
    width, height = canonical_size("top")
    with Image.open(io.BytesIO(result.flat_png)) as opened:
        assert opened.size == (width, height)
        assert opened.mode == "RGB"


# ---------------------------------------------------------------------- contact shadow behaviour


def t_shaped_fixture() -> tuple[bytes, bytes, np.ndarray]:
    """A 'T': a wide bar with a central stem, so the canvas has backdrop below the bar.

    The bar spans the full width at the top; below it the left and right quadrants are backdrop.
    A contact shadow offset downward from the bar is therefore visible there, while the stem
    keeps the centre garment.
    """
    alpha = np.zeros((180, 200), dtype=np.uint8)
    alpha[20:80, 10:190] = 255  # bar
    alpha[20:160, 80:120] = 255  # stem
    photo = photo_with_alpha(alpha)
    return png(photo), png(alpha), alpha


def test_contact_shadow_darkens_backdrop_just_below_the_garment_edge() -> None:
    photo, alpha, _ = t_shaped_fixture()
    with_shadow = rectify(photo, alpha, "top", contact_shadow=True)
    without = rectify(photo, alpha, "top", contact_shadow=False)

    on = np.asarray(Image.open(io.BytesIO(with_shadow.flat_png)), dtype=np.int16)
    off = np.asarray(Image.open(io.BytesIO(without.flat_png)), dtype=np.int16)

    changed = np.any(on != off, axis=2)
    assert changed.any(), "the contact shadow changed no pixel at all"

    # 1. Every pixel the shadow touched is pure backdrop in the shadow-free render: the shadow
    #    is clipped at the silhouette and cannot draw over any garment coverage, not even a soft
    #    edge blend.
    touched_is_backdrop = np.all(off[changed] == np.array(BACKDROP_RGB, dtype=np.int16), axis=1)
    assert touched_is_backdrop.all(), "the shadow darkened a non-backdrop pixel"

    # 2. The darkening is real: the touched pixels are darker, not just different.
    on_luma = on.astype(np.float64).mean(axis=2)
    off_luma = off.astype(np.float64).mean(axis=2)
    assert on_luma[changed].max() < off_luma[changed].max()

    # 3. It sits *below* garment: at least one touched pixel has an opaque garment pixel above it
    #    within the offset + a few blur radii.
    garment = np.all(off == np.array(GARMENT_RGB, dtype=np.int16), axis=2)
    ys, xs = np.nonzero(changed)
    reach = 80
    below_garment = any(
        garment[max(0, y - reach):y, x].any() for y, x in zip(ys.tolist(), xs.tolist(), strict=True)
    )
    assert below_garment, "no shadowed pixel is below a garment pixel"

    # 4. A backdrop pixel far from the garment stays exactly the backdrop.
    far_rows, far_cols = np.nonzero(np.all(off == np.array(BACKDROP_RGB, dtype=np.int16), axis=2))
    far_unshadowed = [
        (y, x)
        for y, x in zip(far_rows.tolist(), far_cols.tolist(), strict=True)
        if not changed[y, x]
    ]
    assert far_unshadowed, "every backdrop pixel was shadowed"
    y, x = far_unshadowed[-1]
    shadowed_backdrop = changed & np.all(off == np.array(BACKDROP_RGB, dtype=np.int16), axis=2)
    assert shadowed_backdrop.any(), "the shadow never touched a pure backdrop pixel"
    assert float(on_luma[shadowed_backdrop].min()) < float(off_luma[y, x]), (
        "the shadowed backdrop is not darker than backdrop far from the garment"
    )


def test_contact_shadow_leaves_garment_pixels_unchanged() -> None:
    photo, alpha, _ = t_shaped_fixture()
    with_shadow = rectify(photo, alpha, "top", contact_shadow=True)
    without = rectify(photo, alpha, "top", contact_shadow=False)

    on = np.asarray(Image.open(io.BytesIO(with_shadow.flat_png)), dtype=np.uint8)
    off = np.asarray(Image.open(io.BytesIO(without.flat_png)), dtype=np.uint8)
    garment = np.all(off == np.array(GARMENT_RGB, dtype=np.uint8), axis=2)
    assert garment.any(), "the fixture's garment did not survive the warp"
    assert np.array_equal(on[garment], off[garment]), (
        "the contact shadow modified a garment pixel"
    )


def test_contact_shadow_is_deterministic_and_documented() -> None:
    photo, alpha, _ = t_shaped_fixture()
    first = rectify(photo, alpha, "top")
    second = rectify(photo, alpha, "top")
    assert first.flat_png == second.flat_png

    notes = first.meta.notes
    assert isinstance(first.meta, StageMeta)
    assert notes["contact_shadow"] is True
    params = notes["contact_shadow_params"]
    assert params["opacity"] > 0.0
    assert params["offset_px"][1] > 0  # shifts downward
    assert params["blur_radius_px"] > 0.0
    assert "backdrop" in str(params["clip"])


def test_contact_shadow_can_be_disabled_and_is_honest_about_it() -> None:
    photo, alpha, _ = t_shaped_fixture()
    result = rectify(photo, alpha, "top", contact_shadow=False)
    assert result.meta.notes["contact_shadow"] is False
    assert "contact_shadow_params" not in result.meta.notes

    width, height = canonical_size("top")
    with Image.open(io.BytesIO(result.flat_png)) as opened:
        assert opened.size == (width, height)

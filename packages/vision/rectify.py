"""STAGE 2 — rectify + flatten. Owner: CV role (E2, ticket E2-T1).

## What is implemented here

**Pure arithmetic (no model, no network):**

* `solve_homography(src, dst)` — the 4-point planar homography from `docs/PLAN.md` E2-T1, solved as
  an 8×8 linear system (DLT with `h33 = 1`) by Gaussian elimination with partial pivoting.
* `apply_homography` / `invert_homography` — forward and inverse mapping in homogeneous
  coordinates, with an explicit refusal when a point maps to infinity.
* `canonical_size` / `target_rect` / `homography_for_quad` — the target flat-lay rectangle per
  category, and the composed matrix that takes a photo quad onto it.
* `clamp_to_frame` — keeps a mapped point inside the output image, so a quad that overhangs the
  source cannot produce out-of-range pixel coordinates for the warp.

**The pixel pipeline (`rectify()`), also implemented:**

1. decode the photo (RGB) and the alpha PNG (L) — mismatched sizes and garbage bytes raise
   `ValueError` naming the culprit;
2. estimate the garment quad from the alpha silhouette (`estimate_quad`): the convex hull of the
   mask boundary, then the maximum-area inscribed quadrilateral of that hull. A rotated rectangle
   or trapezoid is recovered exactly (up to rasterisation); a shape that is not genuinely
   quadrilateral falls back to the axis-aligned bounding box, and `StageMeta.notes` says so;
3. solve the homography quad → canonical canvas for `category`;
4. inverse-map every canvas pixel into the photo and **bilinear-resample** garment and alpha —
   inverse mapping is what avoids holes, forward mapping is what causes them;
5. composite onto the `#F2F1EE` backdrop, adding a **contact shadow** on the backdrop beneath the
   garment (subtle, deterministic, and zeroed wherever the warped alpha is positive, so it never
   darkens a garment pixel), then encode an sRGB PNG with long edge pinned by `canonical_size`
   (≤ 1600px per BRIEF.md);
6. encode that same warped alpha as an 8-bit `L` PNG (`RectifyResult.alpha_flat_png`). It is on
   the flat-lay canvas in the flat-lay geometry because it came from the same inverse map. The
   pipeline and CLI hand it to `prettify` directly — resizing the photo-space alpha instead was
   the bug where the mask and the garment sat in different geometries.

**On the SSIM number.** `evals/metrics/rectify.py` (defined by
`docs/ADR-011-rectify-ssim-semantics.md`) compares the output against a reference re-rendered
without a shadow. The shadow field is exactly zero wherever the warped alpha is positive, so no
garment pixel changes and the number cannot move through garment content. It can still move a
little through the metric's 11×11 SSIM window: a window centred on the silhouette also sees the
shadowed backdrop beside it. Measured on the nine fixtures, the mean moved **0.9790 → 0.9787**;
that is the metric seeing neighbouring backdrop, not the stage damaging a garment, and the correct
response is to report it, not to change the metric. The metric's B1 check still pins the homography
to the alpha *bounding box*; this module now emits a tighter quad when the silhouette is genuinely
a quadrilateral, so a future fixture whose garment *is* a rotated rectangle will fail B1 by design
until ADR-011's documented map is revisited. The fixture set in this repo is not quadrilateral, so
it falls back to the bbox and B1 stays meaningful.

## On numpy

numpy arrived with E1-T3 (matte) and is now used for the resample and composite. The 8×8 solve
stays pure Python on purpose: it is unit-tested to 1e-9 against analytically known matrices, has
called sites that do not need an array dependency, and `numpy.linalg.solve` can replace
`_solve_linear` without touching a caller if ever needed — the function boundaries are already
the right ones.

## Constraints that stay true

* **no generative repainting in this module** — garment pixels must survive the warp, and the
  evidence is `evals/metrics/rectify.py`: SSIM ≥ 0.85 inside the alpha-weighted mask against a
  reference re-rendered under the homography this module declared, plus two exact conformance
  checks (corners, canvas). The metric's definition is
  `docs/ADR-011-rectify-ssim-semantics.md` §2.2 — a *proposal* awaiting adjudication, and the
  reason "SSIM versus the source" cannot be read literally for a geometric stage (§1.2 there).
* output is sRGB PNG, ≤ 1600 px on the long edge, backdrop `#F2F1EE`

    rectify(image: bytes, alpha_png: bytes, category: str) -> RectifyResult
"""

from __future__ import annotations

import io
import math
import time
from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np
from PIL import Image, ImageFilter

from packages.vision.types import StageMeta

# A quad smaller than this (in pixels²) is a mis-tap, not a garment.
MIN_QUAD_AREA = 1.0
# Determinant below which we declare the system singular instead of returning -0.0 noise.
SINGULAR_EPSILON = 1e-12
# Homogeneous w below which a point is treated as mapped to infinity.
INFINITY_EPSILON = 1e-12
# Long edge of the canonical flat-lay, per BRIEF.md ("<=1600px").
DEFAULT_LONG_EDGE_PX = 1200

# --- quad estimation -------------------------------------------------------------------------
# Alpha level that separates garment from transparent halo. The silhouette (not the faint edge)
# is what a corner estimate should follow, and 128 is the same closure the metric uses for its
# binary SSIM evidence.
QUAD_ALPHA_THRESHOLD = 128
# Below this many solid garment pixels the hull is noise; return the bbox and say so.
QUAD_MIN_PIXELS = 32
# The fitted quadrilateral must cover at least this fraction of the convex hull's area to be
# trusted. A rotated rectangle or trapezoid scores ~0.97–1.0; a tee with sleeves, a shoe or a
# belt scores ~0.70–0.88 (measured on the nine repo fixtures). Below the gate the garment is not
# a quadrilateral, so the bbox is the honest answer.
QUAD_HULL_FILL_MIN = 0.95

# --- contact shadow ----------------------------------------------------------------------------
# All shadow geometry is derived from the output canvas, so it is resolution-independent and
# deterministic: a downward offset, a Gaussian blur, and a maximum darkening of the backdrop.
CONTACT_SHADOW_OFFSET_FRACTION = 0.02  # of canvas height; 24 px on a 1200-px-tall canvas
CONTACT_SHADOW_BLUR_FRACTION = 0.015  # of the canvas long edge; 18 px on a 1200-px canvas
CONTACT_SHADOW_OPACITY = 0.20  # maximum fraction of the backdrop's brightness removed

Point = tuple[float, float]
Homography = tuple[float, float, float, float, float, float, float, float, float]
Quad = tuple[Point, Point, Point, Point]

IDENTITY_HOMOGRAPHY: Homography = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0)

# Flat-lay aspect (width / height) per category. These are **design targets, not measurements**:
# they are chosen so a tee, a jean and a shoe each fill the frame without letterboxing. E2-T1's
# eval compares real output against these, and the ratio is recorded here so the report can cite
# the number it was scored against.
CANONICAL_ASPECT: dict[str, float] = {
    "top": 4 / 5,
    "bottom": 4 / 5,
    "dress": 3 / 4,
    "outerwear": 4 / 5,
    "shoe": 4 / 3,
    "accessory": 1.0,
    "other": 4 / 5,
}


# Flat-lay backdrop, BRIEF.md / prompts/02-vision.md: neutral #F2F1EE, sRGB.
BACKDROP_RGB: tuple[int, int, int] = (242, 241, 238)
_RECTIFY_BACKEND = "local_quad_warp_v2"


class DegenerateQuadError(ValueError):
    """The four points cannot define a homography (collinear, duplicated, or non-finite)."""


@dataclass(slots=True)
class RectifyResult:
    flat_png: bytes  # canonical flat-lay, sRGB, <=1600px
    homography: tuple[float, ...]  # 9 values, row-major — kept for debugging/eval overlays
    meta: StageMeta
    # The alpha WARPED onto the same canvas as `flat_png`, produced by the same inverse mapping
    # and bilinear resample (`L` mode, 8-bit, exact canvas size). Consumers must pass this to
    # `prettify`; resizing the photo-space alpha instead puts the mask in a different geometry.
    # Defaults to empty only so test doubles that predate the field still construct a result; the
    # real `rectify()` always fills it.
    alpha_flat_png: bytes = b""


# ---------------------------------------------------------------------------------------
# Small linear-algebra helpers (pure python, float64)
# ---------------------------------------------------------------------------------------
def _solve_linear(matrix: Sequence[Sequence[float]], rhs: Sequence[float]) -> list[float]:
    """Solve `A x = b` for a square system by Gaussian elimination with partial pivoting.

    Raises `DegenerateQuadError` when the matrix is singular (the four points are collinear or two
    of them coincide). Partial pivoting matters even at n=8: a quad whose x-values are all small
    produces a badly scaled column, and an unpivoted elimination loses the solution to rounding.
    """
    size = len(rhs)
    if size == 0 or len(matrix) != size:
        raise ValueError("matrix must be square and match rhs")
    augmented = [list(row) + [float(rhs[index])] for index, row in enumerate(matrix)]

    for column in range(size):
        pivot_row = max(range(column, size), key=lambda row: abs(augmented[row][column]))
        if abs(augmented[pivot_row][column]) < SINGULAR_EPSILON:
            raise DegenerateQuadError(
                f"homography system is singular at column {column} "
                "(collinear or duplicated points)"
            )
        if pivot_row != column:
            augmented[column], augmented[pivot_row] = augmented[pivot_row], augmented[column]

        pivot = augmented[column][column]
        for row in range(column + 1, size):
            factor = augmented[row][column] / pivot
            if factor == 0.0:
                continue
            for index in range(column, size + 1):
                augmented[row][index] -= factor * augmented[column][index]

    solution = [0.0] * size
    for row in range(size - 1, -1, -1):
        total = augmented[row][size]
        for column in range(row + 1, size):
            total -= augmented[row][column] * solution[column]
        solution[row] = total / augmented[row][row]
    return solution


def quad_area(points: Sequence[Point]) -> float:
    """Shoelace area. Absolute, so corner order (CW or CCW) does not matter."""
    total = 0.0
    for index, (x, y) in enumerate(points):
        next_x, next_y = points[(index + 1) % len(points)]
        total += x * next_y - next_x * y
    return abs(total) / 2.0


def _validate_quad(points: Sequence[Point], label: str) -> Quad:
    if len(points) != 4:
        raise DegenerateQuadError(f"{label} needs exactly 4 points, got {len(points)}")
    cleaned: list[Point] = []
    for x, y in points:
        if not (math.isfinite(x) and math.isfinite(y)):
            raise DegenerateQuadError(f"{label} contains a non-finite coordinate")
        cleaned.append((float(x), float(y)))
    if quad_area(cleaned) < MIN_QUAD_AREA:
        raise DegenerateQuadError(f"{label} has near-zero area; the corners are collinear")
    return (cleaned[0], cleaned[1], cleaned[2], cleaned[3])


# ---------------------------------------------------------------------------------------
# Homography
# ---------------------------------------------------------------------------------------
def solve_homography(src: Sequence[Point], dst: Sequence[Point]) -> Homography:
    """The 3×3 matrix mapping `src` onto `dst`, row-major, normalised so `h33 = 1`.

    Each correspondence `(x, y) -> (u, v)` contributes two rows:

        x·h11 + y·h12 + h13 − u·x·h31 − u·y·h32 = u
        x·h21 + y·h22 + h23 − v·x·h31 − v·y·h32 = v

    With four correspondences that is the 8×8 system `_solve_linear` solves. Fixing `h33 = 1` is
    valid for every real quad (the alternative is `h33 = 0`, a homography that sends the whole
    plane onto a line — not a rectangle we can warp to).
    """
    source = _validate_quad(src, "src")
    target = _validate_quad(dst, "dst")

    matrix: list[list[float]] = []
    rhs: list[float] = []
    for (x, y), (u, v) in zip(source, target, strict=True):
        matrix.append([x, y, 1.0, 0.0, 0.0, 0.0, -u * x, -u * y])
        rhs.append(u)
        matrix.append([0.0, 0.0, 0.0, x, y, 1.0, -v * x, -v * y])
        rhs.append(v)

    solved = _solve_linear(matrix, rhs)
    return (
        solved[0],
        solved[1],
        solved[2],
        solved[3],
        solved[4],
        solved[5],
        solved[6],
        solved[7],
        1.0,
    )


def apply_homography(matrix: Sequence[float], point: Point) -> Point:
    """Map one point. Refuses a point that maps to infinity instead of returning `inf`."""
    if len(matrix) != 9:
        raise ValueError("a homography has exactly 9 values")
    x, y = point
    a, b, c, d, e, f, g, h, i = (float(value) for value in matrix)
    w = g * x + h * y + i
    if abs(w) < INFINITY_EPSILON:
        raise DegenerateQuadError(f"point {point} maps to infinity under this homography")
    return ((a * x + b * y + c) / w, (d * x + e * y + f) / w)


def determinant(matrix: Sequence[float]) -> float:
    """Determinant of a row-major 3×3."""
    a, b, c, d, e, f, g, h, i = (float(value) for value in matrix)
    return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)


def invert_homography(matrix: Sequence[float]) -> Homography:
    """The inverse via the adjugate. Raises when the matrix is not invertible."""
    a, b, c, d, e, f, g, h, i = (float(value) for value in matrix)
    det = determinant(matrix)
    if abs(det) < SINGULAR_EPSILON:
        raise DegenerateQuadError("homography is not invertible (determinant ~ 0)")
    adjugate = (
        e * i - f * h,
        c * h - b * i,
        b * f - c * e,
        f * g - d * i,
        a * i - c * g,
        c * d - a * f,
        d * h - e * g,
        b * g - a * h,
        a * e - b * d,
    )
    return (
        adjugate[0] / det,
        adjugate[1] / det,
        adjugate[2] / det,
        adjugate[3] / det,
        adjugate[4] / det,
        adjugate[5] / det,
        adjugate[6] / det,
        adjugate[7] / det,
        adjugate[8] / det,
    )


# ---------------------------------------------------------------------------------------
# Target rectangle
# ---------------------------------------------------------------------------------------
def canonical_size(category: str, long_edge_px: int = DEFAULT_LONG_EDGE_PX) -> tuple[int, int]:
    """The flat-lay canvas for `category`, long edge pinned to `long_edge_px`.

    Unknown categories fall back to `other` rather than raising: a category the VLM invented must
    not crash the pipeline, and `other`'s 4:5 is the neutral choice.
    """
    if long_edge_px <= 0:
        raise ValueError("long_edge_px must be positive")
    aspect = CANONICAL_ASPECT.get(category, CANONICAL_ASPECT["other"])
    if aspect >= 1.0:
        return long_edge_px, max(int(round(long_edge_px / aspect)), 1)
    return max(int(round(long_edge_px * aspect)), 1), long_edge_px


def target_rect(width: int, height: int) -> Quad:
    """The four corners of the target canvas, clockwise from the top-left, as floats."""
    if width <= 0 or height <= 0:
        raise ValueError("target rectangle must have positive extent")
    return (
        (0.0, 0.0),
        (float(width), 0.0),
        (float(width), float(height)),
        (0.0, float(height)),
    )


def homography_for_quad(
    quad: Sequence[Point],
    category: str,
    long_edge_px: int = DEFAULT_LONG_EDGE_PX,
) -> tuple[Homography, int, int]:
    """Compose the garment quad onto the canonical canvas for `category`.

    Corner order is the caller's contract: `quad` must be top-left, top-right, bottom-right,
    bottom-left **of the garment**, matching `target_rect`'s order. A rotated quad is fine; a
    shuffled one produces a mirrored or twisted warp, which is why every eval overlay draws the
    numbered corners.
    """
    width, height = canonical_size(category, long_edge_px)
    matrix = solve_homography(_validate_quad(quad, "quad"), target_rect(width, height))
    return matrix, width, height


def clamp_to_frame(point: Point, width: int, height: int) -> Point:
    """Clamp to the pixel grid `[0, width-1] × [0, height-1]`.

    A quad that overhangs the photo (common: a hanger or a hand in frame) can map a corner to a
    negative coordinate. Bilinear sampling at -0.4 returns garbage or raises depending on the
    backend; clamping keeps the warp defined and is what the SSIM comparison will score.
    """
    if width <= 0 or height <= 0:
        raise ValueError("frame must have positive extent")
    max_x = float(max(width - 1, 0))
    max_y = float(max(height - 1, 0))
    return (min(max(point[0], 0.0), max_x), min(max(point[1], 0.0), max_y))


def warp_quad(
    quad: Sequence[Point],
    category: str,
    long_edge_px: int = DEFAULT_LONG_EDGE_PX,
) -> tuple[list[Point], Homography, int, int]:
    """Map a quad's own corners through the composed homography and clamp them into the canvas.

    Returns `(mapped_corners, homography, width, height)`. For a well-formed quad the mapped corners
    are exactly `target_rect` (up to rounding), so this doubles as the cheapest self-check in a
    test: any drift means the solve is wrong.
    """
    matrix, width, height = homography_for_quad(quad, category, long_edge_px)
    mapped = [clamp_to_frame(apply_homography(matrix, corner), width, height) for corner in quad]
    return mapped, matrix, width, height


def rectify(
    image: bytes,
    alpha_png: bytes,
    category: str,
    *,
    contact_shadow: bool = True,
) -> RectifyResult:
    """Warp the garment onto the canonical flat-lay canvas for `category`.

    Offline, deterministic, no model: the homography is solved from a quadrilateral estimated
    from the alpha silhouette (see `estimate_quad`), every canvas pixel is inverse-mapped and
    bilinearly resampled, the result is composited onto the neutral backdrop, and a contact
    shadow is added beneath the garment. The same inverse map also produces the canvas-sized
    warped alpha (`RectifyResult.alpha_flat_png`), which is the mask callers must give
    `prettify`. Zero network calls.

    `contact_shadow=False` produces the same image without the shadow. It exists so the tests
    (and an evaluator) can subtract the shadow's contribution exactly; the product path always
    leaves it on.
    """
    if not image:
        raise ValueError("rectify(): image bytes are empty")
    if not alpha_png:
        raise ValueError("rectify(): alpha_png bytes are empty")

    started = time.perf_counter()

    photo = _decode_rgb(image)
    alpha = _decode_l_array(alpha_png)
    if alpha.shape != photo.shape[:2]:
        raise ValueError(
            f"rectify(): alpha shape {alpha.shape} does not match image shape {photo.shape[:2]}"
        )

    quad, quad_source, quad_fallback = estimate_quad(alpha)
    matrix, width, height = homography_for_quad(quad, category)
    inverse = invert_homography(matrix)

    # Inverse mapping: for each canvas pixel, find its source location. Vectorised over the
    # canvas; clamping happens in SOURCE coordinates, which is what clamp_to_frame was
    # written for (an overhanging quad maps some canvas pixels outside the photo).
    ys_t, xs_t = np.meshgrid(
        np.arange(height, dtype=np.float64),
        np.arange(width, dtype=np.float64),
        indexing="ij",
    )
    src_x, src_y = _apply_homography_to_grid(inverse, xs_t, ys_t)
    src_x = np.clip(src_x, 0.0, float(photo.shape[1] - 1))
    src_y = np.clip(src_y, 0.0, float(photo.shape[0] - 1))

    garment = np.stack(
        [_bilinear(photo[:, :, ch], src_x, src_y) for ch in range(photo.shape[2])], axis=-1
    )
    # The warped alpha is resampled by the SAME inverse mapping as the garment, so it lives on
    # the canvas in the same geometry. Emitting it here is what lets callers hand `prettify` a
    # mask that lines up with `flat_png`; there is no second resize anywhere.
    alpha_warped = np.clip(_bilinear(alpha.astype(np.float64), src_x, src_y), 0.0, 255.0)
    alpha_soft = alpha_warped / 255.0

    backdrop = np.array(BACKDROP_RGB, dtype=np.float64)
    garment_layer = garment * alpha_soft[..., None]
    backdrop_layer = backdrop * (1.0 - alpha_soft[..., None])

    shadow_strength: np.ndarray | None = None
    shadow_params: dict[str, float | list[int] | str] | None = None
    if contact_shadow:
        shadow_strength, shadow_params = _contact_shadow_strength(alpha_soft, width, height)
        # The shadow multiplies ONLY the backdrop term, and `_contact_shadow_strength` is zero
        # wherever alpha > 0, so every garment pixel (opaque or soft) is bit-for-bit unchanged.
        backdrop_layer = backdrop_layer * (1.0 - shadow_strength[..., None])

    flat = np.clip(garment_layer + backdrop_layer, 0.0, 255.0)
    flat_png = _encode_rgb(np.rint(flat).astype(np.uint8))
    alpha_flat_png = _encode_l(np.rint(alpha_warped).astype(np.uint8))

    seconds = time.perf_counter() - started
    notes: dict[str, object] = {
        "quad_source": quad_source,
        "contact_shadow": shadow_strength is not None,
        "backdrop": f"#{BACKDROP_RGB[0]:02X}{BACKDROP_RGB[1]:02X}{BACKDROP_RGB[2]:02X}",
        "canvas": [width, height],
        "category": category,
        "garment_px": int((alpha > 0).sum()),
        "network_calls": 0,
    }
    if quad_fallback is not None:
        notes["quad_fallback"] = quad_fallback
    if shadow_params is not None:
        notes["contact_shadow_params"] = shadow_params
    meta = StageMeta(
        stage="rectify",
        backend=_RECTIFY_BACKEND,
        device="cpu",
        seconds=seconds,  # measured wall-clock; None would mean UNMEASURED
        notes=notes,
    )
    return RectifyResult(
        flat_png=flat_png,
        homography=tuple(matrix),
        meta=meta,
        alpha_flat_png=alpha_flat_png,
    )


def _decode_rgb(image_bytes: bytes) -> np.ndarray:
    try:
        with Image.open(io.BytesIO(image_bytes)) as opened:
            frame = opened.convert("RGB")
            return np.asarray(frame, dtype=np.float64)
    except ValueError:
        raise
    except Exception as exc:  # noqa: BLE001 - PIL raises a zoo of formats for bad bytes
        raise ValueError(f"rectify(): could not decode image bytes ({exc})") from exc


def _decode_l_array(png_bytes: bytes) -> np.ndarray:
    try:
        with Image.open(io.BytesIO(png_bytes)) as opened:
            frame = opened.load()  # force the decode: a truncated file fails here
            del frame
            if opened.mode in ("RGBA", "LA", "PA"):
                channel = opened.getchannel("A")
            else:
                channel = opened.convert("L")
            return np.asarray(channel, dtype=np.uint8)
    except ValueError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise ValueError(f"rectify(): could not decode alpha_png bytes ({exc})") from exc


def _alpha_bbox_quad(alpha: np.ndarray) -> Quad:
    """The axis-aligned bounding box of the nonzero alpha, as a TL/TR/BR/BL quad.

    This is the fallback used when the silhouette is not a trustworthy quadrilateral. It is
    kept as its own function because the eval metric's B1 check pins the homography to exactly
    this box (ADR-011 §2.3), so the fallback path is also the path that keeps that check
    meaningful.
    """
    ys, xs = np.nonzero(alpha > 0)
    if xs.size == 0:
        raise ValueError("rectify(): alpha contains no garment pixels (no_garment)")
    left, right = float(xs.min()), float(xs.max())
    top, bottom = float(ys.min()), float(ys.max())
    return ((left, top), (right, top), (right, bottom), (left, bottom))


def estimate_quad(alpha: np.ndarray) -> tuple[Quad, str, str | None]:
    """Estimate the garment quadrilateral from the alpha matte. Deterministic, offline.

    Returns `(quad, source, fallback_reason)`:

    * `quad` is in the TL, TR, BR, BL order `homography_for_quad` requires, wound the same way
      as `target_rect` (so the homography's determinant is positive, never a mirror);
    * `source` is `"alpha_quad"` when the silhouette was used, `"alpha_bbox"` on fallback;
    * `fallback_reason` is `None` on success and a human-readable sentence on fallback, which
      `rectify()` copies into `StageMeta.notes["quad_fallback"]`.

    Algorithm: threshold the alpha at `QUAD_ALPHA_THRESHOLD`, take the boundary pixels, build
    their convex hull (monotone chain), then choose the maximum-area quadrilateral inscribed in
    that hull. Four hull vertices are already the answer; for more, the maximum-area inscribed
    quadrilateral is found by trying every hull vertex pair as a diagonal and taking the farthest
    hull vertex on each side. That is O(n³), but hulls are small (22–82 vertices on the repo
    fixtures, ~30 ms worst case).

    The fit is accepted only if its area is at least `QUAD_HULL_FILL_MIN` of the hull's area.
    That gate is what separates "this garment is a rotated rectangle / trapezoid" (fill ≈ 1)
    from "this garment is a tee with sleeves / a shoe / a belt" (fill 0.70–0.88), where the bbox
    is the more honest quad. Degenerate input — no solid pixels, a collinear or <4-vertex hull,
    a near-zero fitted area — also falls back to the bbox rather than returning a degenerate
    quad that the homography solver would refuse.

    Known limitation: the hull is of *all* garment pixels, so a disconnected silhouette (a
    detached accessory, trousers whose legs are far apart) is treated as one convex blob and the
    fitted quad spans the gap. The bbox has the same blind spot; neither is connectivity-aware.
    """
    array = np.asarray(alpha)
    if array.ndim != 2:
        raise ValueError(f"estimate_quad(): alpha must be 2-D, got shape {array.shape}")

    bbox = _alpha_bbox_quad(array)  # also raises "no_garment" when the alpha is empty
    mask = array >= QUAD_ALPHA_THRESHOLD
    solid = int(mask.sum())
    if solid < QUAD_MIN_PIXELS:
        return bbox, "alpha_bbox", (
            f"alpha has {solid} px >= {QUAD_ALPHA_THRESHOLD} "
            f"(fewer than {QUAD_MIN_PIXELS}); using the bounding box"
        )

    boundary = _boundary_points(mask)
    if boundary.shape[0] < 4:
        return bbox, "alpha_bbox", (
            f"the garment boundary has {boundary.shape[0]} distinct pixels; using the bounding box"
        )

    hull = _convex_hull(boundary)
    if len(hull) < 4:
        return bbox, "alpha_bbox", (
            f"the convex hull has {len(hull)} vertices (< 4); using the bounding box"
        )

    fitted = _max_area_quad(hull)
    if fitted is None:
        return bbox, "alpha_bbox", "no 4-vertex quadrilateral fits the hull; using the bounding box"

    quad = _order_quad(fitted)
    hull_area = quad_area(hull)
    fitted_area = quad_area(quad)
    if hull_area <= 0.0 or fitted_area < MIN_QUAD_AREA:
        return bbox, "alpha_bbox", "the fitted quadrilateral has near-zero area; using the bbox"
    fill = fitted_area / hull_area
    if fill < QUAD_HULL_FILL_MIN:
        return bbox, "alpha_bbox", (
            f"the fitted quad covers {fill:.3f} of the hull area "
            f"(< {QUAD_HULL_FILL_MIN:g}); the silhouette is not a quadrilateral, using the bbox"
        )
    return quad, "alpha_quad", None


def _boundary_points(mask: np.ndarray) -> np.ndarray:
    """Unique `(x, y)` pixels of `mask` that have at least one 4-neighbour outside it."""
    up = np.zeros_like(mask)
    up[1:] = mask[:-1]
    down = np.zeros_like(mask)
    down[:-1] = mask[1:]
    left = np.zeros_like(mask)
    left[:, 1:] = mask[:, :-1]
    right = np.zeros_like(mask)
    right[:, :-1] = mask[:, 1:]
    edge = mask & ~(mask & up & down & left & right)
    ys, xs = np.nonzero(edge)
    if xs.size == 0:
        return np.empty((0, 2), dtype=np.int64)
    return np.unique(np.stack([xs, ys], axis=1), axis=0)


def _convex_hull(points: np.ndarray) -> list[Point]:
    """Andrew's monotone chain, counter-clockwise, collinear points removed."""
    ordered = sorted((float(x), float(y)) for x, y in points.tolist())
    if len(ordered) <= 2:
        return ordered

    def turn(o: Point, a: Point, b: Point) -> float:
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lower: list[Point] = []
    for point in ordered:
        while len(lower) >= 2 and turn(lower[-2], lower[-1], point) <= 0.0:
            lower.pop()
        lower.append(point)
    upper: list[Point] = []
    for point in reversed(ordered):
        while len(upper) >= 2 and turn(upper[-2], upper[-1], point) <= 0.0:
            upper.pop()
        upper.append(point)
    return lower[:-1] + upper[:-1]


def _max_area_quad(hull: Sequence[Point]) -> list[Point] | None:
    """The maximum-area quadrilateral whose vertices are hull vertices.

    For a convex quadrilateral the hull has four vertices and is returned unchanged. For more,
    every pair `(i, k)` with at least one vertex on each side is tried as a diagonal; the
    farthest hull vertex on each side maximises the two triangle areas, and their sum is the
    quadrilateral's area. O(n³) with n the hull size, which is small after hull construction.
    """
    count = len(hull)
    if count == 4:
        return list(hull)
    if count < 4:
        return None

    def triangle2(a: Point, b: Point, c: Point) -> float:
        return abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]))

    best_area = -1.0
    best: list[Point] | None = None
    for i in range(count):
        for k in range(i + 2, count):
            if i == 0 and k == count - 1:
                continue  # the other side of this diagonal would be empty
            inner = range(i + 1, k)
            outer = [*range(k + 1, count), *range(0, i)]
            if not inner or not outer:
                continue
            near = max(inner, key=lambda index: triangle2(hull[i], hull[index], hull[k]))
            far = max(outer, key=lambda index: triangle2(hull[i], hull[k], hull[index]))
            area = 0.5 * (
                triangle2(hull[i], hull[near], hull[k]) + triangle2(hull[i], hull[k], hull[far])
            )
            if area > best_area:
                best_area = area
                best = [hull[i], hull[near], hull[k], hull[far]]
    return best


def _signed_area(points: Sequence[Point]) -> float:
    """Shoelace, signed: positive for the winding `target_rect` uses (TL, TR, BR, BL)."""
    total = 0.0
    for index, (x, y) in enumerate(points):
        next_x, next_y = points[(index + 1) % len(points)]
        total += x * next_y - next_x * y
    return total / 2.0


def _order_quad(points: Sequence[Point]) -> Quad:
    """Order four points as TL, TR, BR, BL with the same winding as `target_rect`.

    The four points are sorted by angle around their centroid, rotated so the corner nearest the
    image's top-left (`x + y` smallest, then `y`, then `x`) comes first, and flipped if the
    winding is negative. The result is a valid homography source: `det > 0`, no mirror.
    """
    if len(points) != 4:
        raise DegenerateQuadError(f"a quad needs exactly 4 corners, got {len(points)}")
    cx = sum(point[0] for point in points) / 4.0
    cy = sum(point[1] for point in points) / 4.0
    ordered = sorted(points, key=lambda point: math.atan2(point[1] - cy, point[0] - cx))
    start = min(
        range(4),
        key=lambda i: (ordered[i][0] + ordered[i][1], ordered[i][1], ordered[i][0]),
    )
    quad = tuple(ordered[(start + index) % 4] for index in range(4))
    # Rotating a list of tuples yields `tuple[tuple[float, float], ...]`; narrow it.
    corners: Quad = (quad[0], quad[1], quad[2], quad[3])
    if _signed_area(corners) < 0.0:
        corners = (corners[0], corners[3], corners[2], corners[1])
    return corners


def _contact_shadow_strength(
    alpha_soft: np.ndarray, width: int, height: int
) -> tuple[np.ndarray, dict[str, float | list[int] | str]]:
    """A backdrop-only darkening field for the contact shadow, plus the parameters used.

    The garment's alpha is shifted **down** by `CONTACT_SHADOW_OFFSET_FRACTION · height`, blurred
    with Pillow's Gaussian filter (deterministic, already a dependency) at
    `CONTACT_SHADOW_BLUR_FRACTION · long_edge`, scaled to `CONTACT_SHADOW_OPACITY`, and finally
    zeroed wherever the warped alpha is positive. That last step is the guarantee that the shadow
    is drawn on backdrop pixels only: `rectify()` multiplies only the `1 − alpha` backdrop term
    by `1 − strength`, so a garment pixel — opaque or a soft silhouette blend — keeps every
    garment-contributed photon, and an alpha-weighted SSIM over the garment does not move. The
    field is clipped to `[0, 1]` on the canvas array, so it cannot overflow.
    """
    offset_y = max(1, int(round(CONTACT_SHADOW_OFFSET_FRACTION * height)))
    blur_radius = max(1.0, CONTACT_SHADOW_BLUR_FRACTION * max(width, height))

    shifted = np.zeros_like(alpha_soft)
    if offset_y < height:
        shifted[offset_y:, :] = alpha_soft[: height - offset_y, :]
    source = np.rint(np.clip(shifted, 0.0, 1.0) * 255.0).astype(np.uint8)
    with Image.fromarray(source) as shadow_image:
        blurred = (
            np.asarray(
                shadow_image.filter(ImageFilter.GaussianBlur(radius=blur_radius)),
                dtype=np.float64,
            )
            / 255.0
        )
    strength = np.clip(CONTACT_SHADOW_OPACITY * blurred, 0.0, 1.0)
    # Backdrop-only: any pixel the garment touches (alpha > 0, including a soft silhouette blend)
    # gets zero shadow. This is the literal "never over a garment pixel" rule and it keeps an
    # alpha-weighted SSIM over the garment exactly invariant to the shadow.
    strength = np.where(alpha_soft > 0.0, 0.0, strength)
    params: dict[str, float | list[int] | str] = {
        "offset_px": [0, offset_y],
        "blur_radius_px": round(blur_radius, 3),
        "opacity": CONTACT_SHADOW_OPACITY,
        "clip": "zeroed wherever warped alpha > 0; applied to the backdrop term only",
    }
    return strength, params


def _apply_homography_to_grid(
    matrix: Sequence[float], xs: np.ndarray, ys: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    a, b, c, d, e, f, g, h, i = (float(value) for value in matrix)
    w = g * xs + h * ys + i
    if np.any(np.abs(w) < INFINITY_EPSILON):
        raise DegenerateQuadError("a canvas point maps to infinity under the inverse homography")
    return (a * xs + b * ys + c) / w, (d * xs + e * ys + f) / w


def _bilinear(channel: np.ndarray, xs: np.ndarray, ys: np.ndarray) -> np.ndarray:
    """Bilinear sample of a 2-D channel at float coordinates. Callers pre-clamp."""
    height, width = channel.shape
    x0 = np.clip(np.floor(xs).astype(np.int64), 0, width - 1)
    y0 = np.clip(np.floor(ys).astype(np.int64), 0, height - 1)
    x1 = np.minimum(x0 + 1, width - 1)
    y1 = np.minimum(y0 + 1, height - 1)
    fx = xs - x0
    fy = ys - y0
    top = channel[y0, x0] * (1.0 - fx) + channel[y0, x1] * fx
    bottom = channel[y1, x0] * (1.0 - fx) + channel[y1, x1] * fx
    return top * (1.0 - fy) + bottom * fy


def _encode_rgb(pixels: np.ndarray) -> bytes:
    buffer = io.BytesIO()
    Image.fromarray(pixels).save(buffer, format="PNG", optimize=False)
    return buffer.getvalue()


def _encode_l(pixels: np.ndarray) -> bytes:
    buffer = io.BytesIO()
    Image.fromarray(pixels).save(buffer, format="PNG", optimize=False)
    return buffer.getvalue()

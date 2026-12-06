"""STAGE 1 — garment segmentation. Owner: CV role (E1, ticket E1-T2).

    segment(image: bytes, backend: SegmentBackend) -> SegmentResult
    SegmentResult.mask_png   # 8-bit single channel, 255 = garment, soft edges allowed
    SegmentResult.meta       # StageMeta(backend=..., device=...)

Model order (frozen in BRIEF.md): SAM 2.1 hosted → BiRefNet → U²-Net.
**Two of those three paths exist in this file: BiRefNet and U²-Net.** SAM 2.1 hosted still
raises `SegmentBackendUnavailable`, which is a `StageNotImplemented`: the worker treats it
as a deterministic terminal failure and does not burn the retry budget on it.

Both local backends run through **onnxruntime**, not torch. That is why "no torch" was
never a blocker for them, and why a backend can be runnable with no accelerator at all.
Whether BiRefNet can run is `birefnet_available()`'s answer, and only its answer: the
runtime policy asks that function rather than keeping a second copy of the fact.

Backend selection is *not* repeated here. `segment()` takes the label it is given and
refuses to guess: resolving policy in two places is how a silent model swap happens.
Callers use `runtime.probe().backend`; the stage CLI below does exactly that.

The weights are never downloaded from inside this function
---------------------------------------------------------
A stage that fetches hundreds of megabytes on first call is a stage that makes a network
call in a pipeline whose contract says there are none, and it turns a missing file into a
multi-minute stall inside a job. So: missing file ⇒ `SegmentBackendUnavailable` naming the
path, and provisioning stays outside the pipeline. U²-Net's 176 MB file is fetched by
`make fetch-models`; the ONNX BiRefNet artifact is placed in the cache directory out of
band (it is ~973 MB, so it is not in the repo and CI never has it).

Pre/post-processing, per backend
--------------------------------
* **U²-Net** input is 320×320, ImageNet mean/std, CHW float32. Output `d0` (the fused
  head) is min-max normalised, then resized to the source size. Bilinear upscaling from
  320px **lowers the peak**, so the resized field is divided by its own maximum before
  quantising: without that, the mask can top out at 247 and `matte()` finds no `== 255`
  interior to clamp against. `peak_restored` in `notes` says whether that correction fired.
* **BiRefNet** input is 1024×1024 and its normalisation is **read from the artifact's
  `preprocessor_config.json`** rather than assumed from U²-Net's constants. The pinned
  ONNX artifact consumes `input_image` `[1,3,1024,1024]` float32 and emits `output_image`
  `[1,1,1024,1024]` float32 **logits** (observed range roughly −82…20 on a real fixture),
  so output is passed through a sigmoid before resizing. There is deliberately **no
  min-max normalisation and no peak restore** on this path: a probability field is not a
  score field, and stretching it would turn a low-confidence non-garment into an opaque
  one. A saturated core already yields `== 255` at every source size measured; if the
  model is not confident, an absent opaque interior is the honest result.
* Ties into `matte()` (E1-T3) by convention, not by import: matte treats `== 255` as
  interior.

What this does NOT do yet
-------------------------
* No `no_garment` decision. CONTRACTS §4 has the reason code, but the threshold that would
  trigger it is a number nobody has measured — so `mask_coverage` is reported and the
  decision waits for the golden set (E0-T1/E1-T4). A guessed threshold here would reject
  real photos and we would never know why.
* No acceleration beyond CPU. `CoreMLExecutionProvider` is available on Apple silicon and
  is deliberately not used: switching to it without a measured IoU/latency comparison is a
  silent model swap in hardware clothing. `notes["providers"]` records what actually ran.
  This is why `runtime.probe()` reports `device="cpu"` for both local backends.
* Colour decontamination and edge refinement belong to `matte()`, not here.

The signature is frozen by `test_public_signatures_are_stable`; changing it is a contract
change (`docs/CONTRACTS.md`), not a refactor.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import sys
import time
from dataclasses import asdict, dataclass
from functools import lru_cache
from pathlib import Path

import numpy as np
import onnxruntime as ort
from PIL import Image

from packages.vision import StageNotImplemented
from packages.vision.types import SegmentBackend, StageMeta

# ----------------------------------------------------------------------------- constants

INPUT_SIZE = 320
_IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
_IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)

WEIGHTS_DIR_ENV = "SNAPLIST_MODEL_DIR"
U2NET_FILENAME = "u2net.onnx"
# Pinned to the file this build was measured against, so a swapped or truncated download
# fails at load time instead of quietly producing worse masks for a week.
U2NET_SHA256 = "8d10d2f3bb75ae3b6d527c77944fc5e7dcd94b29809d47a739a7a728a912b491"
U2NET_BYTES = 175_997_641

BIREFNET_DIRNAME = "birefnet"
BIREFNET_FILENAME = "model.onnx"
BIREFNET_CONFIG_FILENAME = "preprocessor_config.json"
# Verified from the artifact on disk, not copied from U²-Net: preprocessor_config.json says
# 1024×1024 and the ONNX session reports input_image [1,3,1024,1024].
BIREFNET_INPUT_SIZE = 1024
# Pinned like the U²-Net file: the 972 MB artifact this backend was measured against.
BIREFNET_SHA256 = "58f621f00f5d756097615970a88a791584600dcf7c45b18a0a6267535a1ebd3c"
BIREFNET_BYTES = 972_666_916

_PROVIDERS = ("CPUExecutionProvider",)
# Both backends emit a probability-like field; a perfectly flat one carries no garment
# information at all, and either min-max normalising or peak-restoring it would amplify
# rounding noise into a mask.
_DEGENERATE_SPAN = 1e-6

# Pillow's resampling constants match the torchvision/ViTFeatureExtractor numbering used by
# preprocessor_config.json (`"resample": 2` ⇒ bilinear).
_PIL_RESAMPLE = {
    0: Image.NEAREST,
    1: Image.LANCZOS,
    2: Image.BILINEAR,
    3: Image.BICUBIC,
    4: Image.BOX,
    5: Image.HAMMING,
}

_QUALITY_NOTE = (
    "u2net is the cheap backend selected by policy on a CPU-only machine: expect a lower "
    "IoU than SAM 2.1 on thin straps, knit edges and low-contrast backgrounds"
)
_BIREFNET_QUALITY_NOTE = (
    "birefnet is the strongest local backend in the frozen model order: 1024px ONNX "
    "inference on the CPU execution provider, several seconds per photo, normally a better "
    "mask than u2net on thin edges and low-contrast backgrounds"
)


class SegmentBackendUnavailable(StageNotImplemented):
    """A backend named by the runtime policy that this build cannot run.

    Subclasses `StageNotImplemented` on purpose: "sam2_hosted needs Modal credentials" is
    deterministic, so the worker must terminate the job immediately rather than retry it
    three times and refund it. Missing local weights are just as deterministic: a retry
    cannot create a 973 MB file that the stage refuses to download.
    """


@dataclass(slots=True)
class SegmentResult:
    mask_png: bytes
    meta: StageMeta


# ------------------------------------------------------------------------- weights/model


def _models_dir() -> Path:
    """The weights root. Never creates the directory, never downloads."""
    override = os.environ.get(WEIGHTS_DIR_ENV, "").strip()
    if override:
        return Path(override).expanduser()
    return Path.home() / ".cache" / "snaplist" / "models"


def weights_path() -> Path:
    """Where the U²-Net weights are looked for."""
    return _models_dir() / U2NET_FILENAME


def birefnet_weights_path() -> Path:
    """Where the ONNX BiRefNet artifact is looked for."""
    return _models_dir() / BIREFNET_DIRNAME / BIREFNET_FILENAME


def birefnet_config_path() -> Path:
    """The preprocessing contract shipped beside the ONNX BiRefNet artifact."""
    return _models_dir() / BIREFNET_DIRNAME / BIREFNET_CONFIG_FILENAME


def fetch_hint() -> str:
    """The sentence a missing-weights failure carries, so the fix is inside the error."""
    size_mb = U2NET_BYTES / 1e6
    return f"run `make fetch-models` (downloads {size_mb:.0f} MB once into {weights_path().parent})"


def birefnet_fetch_hint() -> str:
    """BiRefNet is provisioned out of band; the error still has to name the exact target."""
    return (
        f"place the ONNX artifact at {birefnet_weights_path()} (sha256 {BIREFNET_SHA256}, "
        f"{BIREFNET_BYTES} bytes) together with {BIREFNET_CONFIG_FILENAME}; this stage never "
        "downloads weights (zero network calls)"
    )


@lru_cache(maxsize=4)
def _file_digest(path_str: str, size: int, mtime_ns: int) -> str:
    """sha256, cached on (path, size, mtime) so probe + load do not hash ~1 GB twice."""
    del size, mtime_ns  # cache-key inputs only; the file is read once
    digest = hashlib.sha256()
    with Path(path_str).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _verify_weights(
    path: Path, expected_sha256: str | None = None, label: str | None = None
) -> str:
    """sha256 of the file on disk, checked against the pin. Returns the digest.

    `None` means "the U²-Net pin", resolved at call time rather than as a bound default so
    the module constant remains the single source of truth (and tests can retarget it).
    """
    expected = U2NET_SHA256 if expected_sha256 is None else expected_sha256
    name = "u2net" if label is None else label
    stat = path.stat()
    actual = _file_digest(str(path), stat.st_size, stat.st_mtime_ns)
    if actual != expected:
        hint = fetch_hint() if name == "u2net" else birefnet_fetch_hint()
        raise SegmentBackendUnavailable(
            f"{name} weights at {path} have sha256 {actual}, expected {expected}; "
            f"the file is corrupt or a different model — delete it and {hint}"
        )
    return actual


@lru_cache(maxsize=4)
def _load_session(
    path_str: str, expected_sha256: str | None = None, label: str | None = None
) -> tuple[ort.InferenceSession, str]:
    """Verify the file, then open the ONNX session. Cached: load is ~0.1 s, hashing is not."""
    digest = _verify_weights(Path(path_str), expected_sha256, label)
    session = ort.InferenceSession(path_str, providers=list(_PROVIDERS))
    return session, digest


@dataclass(slots=True, frozen=True)
class BirefNetInputSpec:
    """The preprocessing contract read from the artifact's preprocessor_config.json."""

    height: int
    width: int
    mean: tuple[float, float, float]
    std: tuple[float, float, float]
    rescale_factor: float
    resample: int


def _load_birefnet_input_spec(config_path: Path | None = None) -> BirefNetInputSpec:
    """Read and validate BiRefNet's preprocessing contract. No hardcoded normalisation.

    The values happen to equal ImageNet's, but this build reads them from the artifact
    because a future re-export may not. The size is validated against the pinned ONNX
    input shape: a config that disagrees with the model would fail inside the session
    with an opaque shape error, which is exactly the kind of quiet mismatch the pin and
    this check exist to catch.
    """
    path = config_path or birefnet_config_path()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except OSError as exc:
        raise SegmentBackendUnavailable(
            f"BiRefNet preprocessor config is not readable at {path} ({exc}); "
            f"{birefnet_fetch_hint()}"
        ) from exc
    except json.JSONDecodeError as exc:
        raise SegmentBackendUnavailable(
            f"BiRefNet preprocessor config at {path} is not valid JSON ({exc})"
        ) from exc
    if not isinstance(raw, dict):
        raise SegmentBackendUnavailable(
            f"BiRefNet preprocessor config at {path} must be a JSON object, got "
            f"{type(raw).__name__}"
        )

    try:
        size = raw["size"]
        height = int(size["height"])
        width = int(size["width"])
        mean = tuple(float(value) for value in raw["image_mean"])
        std = tuple(float(value) for value in raw["image_std"])
        rescale = float(raw["rescale_factor"])
        resample = int(raw.get("resample", 2))
    except (KeyError, TypeError, ValueError) as exc:
        raise SegmentBackendUnavailable(
            f"BiRefNet preprocessor config at {path} is missing or malforms a required "
            f"field ({type(exc).__name__}: {exc})"
        ) from exc

    preprocessing_enabled = (
        raw.get("do_resize", True)
        and raw.get("do_rescale", True)
        and raw.get("do_normalize", True)
    )
    if not preprocessing_enabled:
        raise SegmentBackendUnavailable(
            f"BiRefNet preprocessor config at {path} disables resize/rescale/normalize; "
            "this implementation assumes all three are enabled"
        )
    if (height, width) != (BIREFNET_INPUT_SIZE, BIREFNET_INPUT_SIZE):
        raise SegmentBackendUnavailable(
            f"BiRefNet preprocessor config at {path} declares {width}×{height}, but the "
            f"pinned ONNX artifact consumes {BIREFNET_INPUT_SIZE}×{BIREFNET_INPUT_SIZE}"
        )
    if len(mean) != 3 or len(std) != 3 or any(value <= 0.0 for value in std):
        raise SegmentBackendUnavailable(
            f"BiRefNet preprocessor config at {path} must carry three positive std values "
            f"and three mean values; got mean={mean}, std={std}"
        )
    if rescale <= 0.0:
        raise SegmentBackendUnavailable(
            f"BiRefNet preprocessor config at {path} has a non-positive rescale_factor "
            f"({rescale})"
        )
    if resample not in _PIL_RESAMPLE:
        raise SegmentBackendUnavailable(
            f"BiRefNet preprocessor config at {path} uses resample={resample}, which this "
            f"build cannot map to Pillow (known: {sorted(_PIL_RESAMPLE)})"
        )

    return BirefNetInputSpec(
        height=height,
        width=width,
        mean=(mean[0], mean[1], mean[2]),
        std=(std[0], std[1], std[2]),
        rescale_factor=rescale,
        resample=resample,
    )


# ---------------------------------------------------------------------------- pixel work


def _decode(image: bytes) -> Image.Image:
    """Decode photo bytes to RGB, or fail loudly with the stage named."""
    if not image:
        raise ValueError("segment(): image bytes are empty")
    try:
        with Image.open(io.BytesIO(image)) as opened:
            frame = opened.load()  # force the decode: a truncated file fails here
            del frame
            return opened.convert("RGB").copy()
    except ValueError:
        raise
    except Exception as exc:  # noqa: BLE001 - PIL raises a zoo of formats for bad bytes
        raise ValueError(f"segment(): could not decode image bytes as an image ({exc})") from exc


def _preprocess(image: Image.Image) -> np.ndarray:
    """RGB → 1×3×320×320 float32, ImageNet-normalised. The U²-Net input contract."""
    resized = image.resize((INPUT_SIZE, INPUT_SIZE), Image.BILINEAR)
    array = np.asarray(resized, dtype=np.float32) / 255.0
    array = (array - _IMAGENET_MEAN) / _IMAGENET_STD
    return np.ascontiguousarray(array.transpose(2, 0, 1)[None, ...], dtype=np.float32)


def _postprocess(prediction: np.ndarray, size: tuple[int, int]) -> tuple[np.ndarray, dict]:
    """d0 → uint8 mask at the source size, plus the numbers a reviewer will ask for."""
    field = np.asarray(prediction, dtype=np.float32).reshape(INPUT_SIZE, INPUT_SIZE)
    raw_peak = float(field.max())
    span = raw_peak - float(field.min())
    if span < _DEGENERATE_SPAN:
        zeros = np.zeros((size[1], size[0]), dtype=np.uint8)
        return zeros, {"raw_peak": raw_peak, "peak_restored": False, "degenerate": True}

    normalised = (field - field.min()) / span  # reference U²-Net postprocessing
    upscaled = np.asarray(
        Image.fromarray(normalised).resize(size, Image.BILINEAR), dtype=np.float32
    )
    # Bilinear upscaling averages the peak with its neighbours, so the maximum can land
    # below 1.0. Dividing by the observed peak restores exactly one 255 pixel, which is
    # what matte() needs to find an opaque interior to clamp against.
    peak = float(upscaled.max())
    peak_restored = 0.0 < peak < 1.0
    if peak_restored:
        upscaled = upscaled / peak

    mask = np.rint(np.clip(upscaled, 0.0, 1.0) * 255.0).astype(np.uint8)
    return mask, {"raw_peak": raw_peak, "peak_restored": peak_restored, "degenerate": False}


def _preprocess_birefnet(image: Image.Image, spec: BirefNetInputSpec) -> np.ndarray:
    """RGB → 1×3×H×W float32, normalised exactly as the artifact's config says."""
    resized = image.resize((spec.width, spec.height), _PIL_RESAMPLE[spec.resample])
    array = np.asarray(resized, dtype=np.float32) * spec.rescale_factor
    mean = np.asarray(spec.mean, dtype=np.float32)
    std = np.asarray(spec.std, dtype=np.float32)
    array = (array - mean) / std
    return np.ascontiguousarray(array.transpose(2, 0, 1)[None, ...], dtype=np.float32)


def _sigmoid(field: np.ndarray) -> np.ndarray:
    """Numerically stable logistic. BiRefNet's ONNX output is logits, not probabilities."""
    logits = np.asarray(field, dtype=np.float32)
    out = np.empty_like(logits)
    positive = logits >= 0.0
    out[positive] = 1.0 / (1.0 + np.exp(-logits[positive]))
    exp_negative = np.exp(logits[~positive])
    out[~positive] = exp_negative / (1.0 + exp_negative)
    return out


def _postprocess_birefnet(
    prediction: np.ndarray, size: tuple[int, int], input_size: int = BIREFNET_INPUT_SIZE
) -> tuple[np.ndarray, dict]:
    """Logits → sigmoid probabilities → uint8 mask at the source size.

    No min-max normalisation and no peak restore: those are right for U²-Net's `d0` score
    head and wrong for a probability. The observed artifact saturates (a confident garment
    core is exactly 1.0 at 1024px), so the 255 interior `matte()` needs survives resizing
    to every fixture size measured; when it does not exist, the model is not confident.
    """
    logits = np.asarray(prediction, dtype=np.float32).reshape(input_size, input_size)
    probabilities = _sigmoid(logits)
    raw_peak = float(probabilities.max())
    span = raw_peak - float(probabilities.min())
    notes = {
        "raw_peak": raw_peak,
        "raw_logit_min": float(logits.min()),
        "raw_logit_max": float(logits.max()),
        "output_semantics": "logits",
        "sigmoid_applied": True,
        "peak_restored": False,
        "degenerate": span < _DEGENERATE_SPAN,
    }
    if notes["degenerate"]:
        return np.zeros((size[1], size[0]), dtype=np.uint8), notes

    upscaled = np.asarray(
        Image.fromarray(probabilities).resize(size, Image.BILINEAR), dtype=np.float32
    )
    mask = np.rint(np.clip(upscaled, 0.0, 1.0) * 255.0).astype(np.uint8)
    return mask, notes


def _encode(mask: np.ndarray) -> bytes:
    buffer = io.BytesIO()
    Image.fromarray(mask).save(buffer, format="PNG", optimize=False)
    return buffer.getvalue()


# --------------------------------------------------------------------------------- stage


def sam2_hosted_available() -> tuple[bool, str]:
    """Can this build run hosted SAM 2.1? `(runnable, why-not)` — and the answer is no.

    The backend is unimplemented: `segment(SAM2_HOSTED)` refuses unconditionally. The env
    credentials `MODAL_TOKEN_ID` / `MODAL_TOKEN_SECRET` exist for the job worker (E5-T3) and
    CatVTON (E4-T2); their presence says nothing about whether this stage can run. This
    function exists so `runtime.probe()` asks the backend instead of inferring it from a
    capability the process merely possesses — the same correction rule 3 already made for
    BiRefNet, and the reason `probe()` no longer selects a backend whose every call fails.

    When a hosted implementation lands, this returns `(True, "")` after checking its own
    deployment signal, and the probe's rule 2 starts working with no change there.
    """
    return (
        False,
        "this build has no hosted SAM 2.1 implementation (segment() refuses SAM2_HOSTED); "
        "MODAL_TOKEN_ID/SECRET alone do not make it runnable",
    )


def birefnet_available() -> tuple[bool, str]:
    """Can this build run BiRefNet? `(runnable, why-not)`, and this is the only copy of it.

    Truth, checked against the artifact rather than asserted: onnxruntime must expose a CPU
    execution provider, the pinned ONNX file must be present at the expected path, be the
    pinnings' size and digest, and carry a readable `preprocessor_config.json` whose input
    size matches the artifact. Only then is `(True, "")` returned. Every other path returns
    a reason naming what is missing, because E2-T2 round 2 showed how a refusal sentence
    that outlives its fact misleads `runtime.probe()` into selecting a backend that cannot
    run. The policy asks this function before selecting; the refusal message is built from
    the same string.

    Hashing the ~973 MB file is cached on `(path, size, mtime)` (`_file_digest`), so the
    probe and a subsequent load do not each pay for a full read.

    Returns a reason string even when `True` (empty), so callers can format one message.
    """
    try:
        providers = set(ort.get_available_providers())
    except Exception as exc:  # noqa: BLE001 - any provider query failure means "cannot run"
        return False, (
            "onnxruntime is present but its execution providers cannot be queried "
            f"({type(exc).__name__}: {exc})"
        )
    if "CPUExecutionProvider" not in providers:
        return False, (
            "onnxruntime has no CPUExecutionProvider (available: "
            f"{sorted(providers)}); the BiRefNet path needs it"
        )

    path = birefnet_weights_path()
    if not path.is_file():
        return False, (
            f"BiRefNet weights are not on disk at {path}; {birefnet_fetch_hint()}"
        )
    try:
        size = path.stat().st_size
    except OSError as exc:
        return False, f"BiRefNet weights at {path} are not readable ({exc})"
    if size != BIREFNET_BYTES:
        return False, (
            f"BiRefNet weights at {path} are {size} bytes, expected {BIREFNET_BYTES}; the "
            "file is truncated or not the pinned artifact — replace it"
        )
    try:
        _load_birefnet_input_spec()
    except SegmentBackendUnavailable as exc:
        return False, str(exc)
    try:
        _verify_weights(path, BIREFNET_SHA256, "birefnet")
    except SegmentBackendUnavailable as exc:
        return False, str(exc)
    except OSError as exc:  # file vanished or became unreadable after the stat
        return False, f"BiRefNet weights at {path} are not readable ({exc})"
    return True, ""


def _run_u2net(decoded: Image.Image) -> SegmentResult:
    """The cheap backend: unchanged input/output contract, pinned 176 MB weights."""
    path = weights_path()
    if not path.is_file():
        raise SegmentBackendUnavailable(
            f"u2net weights are not on disk at {path}; {fetch_hint()} and retry "
            "(docs/PLAN.md ticket E1-T2). This stage never downloads them itself: the "
            "pipeline contract is zero network calls"
        )

    started = time.perf_counter()
    batch = _preprocess(decoded)

    session, digest = _load_session(str(path))
    input_name = session.get_inputs()[0].name
    inference_started = time.perf_counter()
    outputs = session.run(None, {input_name: batch})
    inference_seconds = time.perf_counter() - inference_started

    mask, mask_notes = _postprocess(outputs[0], decoded.size)
    mask_png = _encode(mask)
    seconds = time.perf_counter() - started

    pixels = int(mask.size)
    mask_px = int((mask > 0).sum())
    meta = StageMeta(
        stage="segment",
        backend=SegmentBackend.U2NET,
        device="cpu",
        seconds=seconds,  # measured wall-clock; the harness treats None as UNMEASURED
        notes={
            "model_file": str(path),
            "model_sha256": digest,
            "input_size": INPUT_SIZE,
            "providers": list(_PROVIDERS),
            "inference_seconds": inference_seconds,
            "mask_px": mask_px,
            "mask_coverage": round(mask_px / pixels, 4) if pixels else 0.0,
            "network_calls": 0,
            "quality_note": _QUALITY_NOTE,
            **mask_notes,
        },
    )
    return SegmentResult(mask_png=mask_png, meta=meta)


def _run_birefnet(decoded: Image.Image) -> SegmentResult:
    """The stronger local backend: 1024px ONNX logits → sigmoid → soft mask."""
    runnable, why_not = birefnet_available()
    if not runnable:
        raise SegmentBackendUnavailable(
            f"birefnet backend cannot run here: {why_not}. Pass SegmentBackend.U2NET, or "
            "runtime.probe(), which checks this before selecting a backend "
            "(docs/PLAN.md ticket E1-T2)"
        )

    path = birefnet_weights_path()
    spec = _load_birefnet_input_spec()
    started = time.perf_counter()
    batch = _preprocess_birefnet(decoded, spec)

    session, digest = _load_session(str(path), BIREFNET_SHA256, "birefnet")
    input_name = session.get_inputs()[0].name
    inference_started = time.perf_counter()
    outputs = session.run(None, {input_name: batch})
    inference_seconds = time.perf_counter() - inference_started

    mask, mask_notes = _postprocess_birefnet(outputs[0], decoded.size, spec.height)
    mask_png = _encode(mask)
    seconds = time.perf_counter() - started

    pixels = int(mask.size)
    mask_px = int((mask > 0).sum())
    meta = StageMeta(
        stage="segment",
        backend=SegmentBackend.BIREFNET,
        device="cpu",
        seconds=seconds,  # measured wall-clock; the harness treats None as UNMEASURED
        notes={
            "model_file": str(path),
            "model_sha256": digest,
            "input_size": BIREFNET_INPUT_SIZE,
            "input_shape": [spec.height, spec.width],
            "input_mean": list(spec.mean),
            "input_std": list(spec.std),
            "rescale_factor": spec.rescale_factor,
            "resample": spec.resample,
            "providers": list(_PROVIDERS),
            "inference_seconds": inference_seconds,
            "mask_px": mask_px,
            "mask_coverage": round(mask_px / pixels, 4) if pixels else 0.0,
            "network_calls": 0,
            "quality_note": _BIREFNET_QUALITY_NOTE,
            **mask_notes,
        },
    )
    return SegmentResult(mask_png=mask_png, meta=meta)


def segment(image: bytes, backend: SegmentBackend = SegmentBackend.SAM2_HOSTED) -> SegmentResult:
    """Segment one garment photo. Offline, deterministic, no network call.

    `backend` must come from `runtime.probe()` (or from the stage CLI, which asks the
    probe). The default is the contract primary, so forgetting the argument fails loudly on
    a machine that cannot run SAM 2.1 instead of silently downgrading.
    """
    decoded = _decode(image)  # validated first: a bad photo must not reach model load

    if backend is SegmentBackend.U2NET:
        return _run_u2net(decoded)
    if backend is SegmentBackend.BIREFNET:
        return _run_birefnet(decoded)
    if backend is SegmentBackend.SAM2_HOSTED:
        raise SegmentBackendUnavailable(
            "sam2_hosted backend needs MODAL_TOKEN_ID/MODAL_TOKEN_SECRET and a deployed "
            "endpoint; neither exists in this build (docs/PLAN.md ticket E1-T2, gated on "
            "E5-T4 storage). Pass runtime.probe().backend to use the local backend"
        )
    raise SegmentBackendUnavailable(
        f"backend={backend!r} is not a runnable backend; pass runtime.probe().backend "
        "rather than letting the stage guess"
    )


# ---------------------------------------------------------------------------- stage CLI
# Not the pipeline CLI (`python -m packages.vision.cli`): that one promises
# prettified.png/cutout.png/attributes.json and cannot finish until E2/E3 exist. This one
# runs exactly one stage, which is what an E1-T2 acceptance needs in order to be repeatable.


def main(argv: list[str] | None = None) -> int:
    from packages.vision.runtime import probe  # local: keep the import off the stage path

    usable = [b.value for b in SegmentBackend if b is not SegmentBackend.UNMEASURED]
    parser = argparse.ArgumentParser(prog="python -m packages.vision.segment")
    parser.add_argument("--in", dest="src", required=True, help="input photo")
    parser.add_argument("--out", dest="dst", required=True, help="output directory")
    parser.add_argument(
        "--backend", choices=usable, default=None, help="override probe() (for A/B checks)"
    )
    args = parser.parse_args(argv)

    runtime = probe()
    backend = SegmentBackend(args.backend) if args.backend else runtime.backend
    print(f"probe: backend={runtime.backend.value} device={runtime.device} ({runtime.reason})")

    source = Path(args.src)
    try:
        image = source.read_bytes()
    except OSError as exc:
        print(f"cannot read {source}: {exc}", file=sys.stderr)
        return 2

    try:
        result = segment(image, backend)
    except (SegmentBackendUnavailable, ValueError) as exc:
        print(f"SEGMENT FAILED: {exc}", file=sys.stderr)
        return 2

    dst = Path(args.dst)
    dst.mkdir(parents=True, exist_ok=True)
    mask_file = dst / "mask.png"
    mask_file.write_bytes(result.mask_png)
    print(f"wrote {mask_file} ({len(result.mask_png)} bytes)")

    meta = asdict(result.meta)
    meta["backend"] = str(result.meta.backend)
    print(json.dumps(meta, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

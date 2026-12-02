"""Tests for the E1-T2 BiRefNet backend (packages/vision/segment.py).

Two tiers, deliberately:

* **Weight-independent.** Availability truth, config parsing, preprocessing, logits →
  sigmoid postprocessing, and the `segment()` branch using a stub artifact plus a
  `FakeBirefNetSession`. These run in CI, where the ~973 MB ONNX file does not exist.
* **Weight-gated.** One integration test opens the real artifact and segments a real
  fixture. It skips with the exact availability reason when the file is absent, so CI
  stays green without pretending it measured anything.

The integration test is the one that proves the artifact really has the input/output
contract this module encodes: 1024×1024 input, config-driven ImageNet normalisation,
`[1,1,1024,1024]` logits out.
"""

from __future__ import annotations

import hashlib
import io
import json
import socket
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from PIL import Image

import packages.vision.segment as segment_module
from packages.vision.segment import (
    BIREFNET_BYTES,
    BIREFNET_INPUT_SIZE,
    BIREFNET_SHA256,
    INPUT_SIZE,
    _load_birefnet_input_spec,
    _postprocess_birefnet,
    _preprocess_birefnet,
    birefnet_available,
    birefnet_weights_path,
    segment,
)
from packages.vision.types import SegmentBackend

FIXTURE = (
    Path(__file__).resolve().parents[3]
    / "evals"
    / "golden-provisional"
    / "photos"
    / "top-01.jpg"
)
_RUNNABLE, _WHY_NOT = birefnet_available()


@pytest.fixture(autouse=True)
def _no_sockets(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Neither availability nor segmentation may reach the network."""

    def _trap(*args: object, **kwargs: object) -> None:
        raise AssertionError("BiRefNet path attempted a network call")

    monkeypatch.setattr(socket, "socket", _trap)
    monkeypatch.setattr(socket, "create_connection", _trap)
    yield


def photo(size: tuple[int, int] = (480, 640)) -> bytes:
    """Synthetic garment bytes; distinct regions make soft-edge assertions meaningful."""
    width, height = size
    array = np.full((height, width, 3), (18, 18, 20), dtype=np.uint8)
    array[height // 5 : height * 4 // 5, width // 4 : width * 3 // 4] = (90, 130, 160)
    buffer = io.BytesIO()
    Image.fromarray(array).save(buffer, format="PNG")
    return buffer.getvalue()


def write_config(
    directory: Path,
    *,
    size: int = BIREFNET_INPUT_SIZE,
    mean: tuple[float, float, float] = (0.485, 0.456, 0.406),
    std: tuple[float, float, float] = (0.229, 0.224, 0.225),
    resample: int = 2,
    **overrides: object,
) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    payload: dict[str, object] = {
        "do_normalize": True,
        "do_rescale": True,
        "do_resize": True,
        "image_mean": list(mean),
        "image_std": list(std),
        "resample": resample,
        "rescale_factor": 1.0 / 255.0,
        "size": {"height": size, "width": size},
    }
    payload.update(overrides)
    path = directory / "preprocessor_config.json"
    path.write_text(json.dumps(payload), encoding="utf-8")
    return path


def install_artifact(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    model_bytes: bytes = b"stub-onnx-artifact",
    with_config: bool = True,
    **config: object,
) -> Path:
    """Create a models root with BiRefNet's two files and point the stage at it."""
    models = tmp_path / "models"
    birefnet_dir = models / "birefnet"
    birefnet_dir.mkdir(parents=True)
    (birefnet_dir / "model.onnx").write_bytes(model_bytes)
    if with_config:
        write_config(birefnet_dir, **config)
    monkeypatch.setenv(segment_module.WEIGHTS_DIR_ENV, str(models))
    return birefnet_dir


def pin_to_stub(monkeypatch: pytest.MonkeyPatch, model_bytes: bytes) -> str:
    """Make the stub the pinned artifact, so availability can reach `True` without 973 MB."""
    digest = hashlib.sha256(model_bytes).hexdigest()
    monkeypatch.setattr(segment_module, "BIREFNET_BYTES", len(model_bytes))
    monkeypatch.setattr(segment_module, "BIREFNET_SHA256", digest)
    return digest


def block_logits(peak: float = 10.0, background: float = -10.0) -> np.ndarray:
    """Logits: a large confident garment block on a confident background."""
    field = np.full((1, 1, BIREFNET_INPUT_SIZE, BIREFNET_INPUT_SIZE), background, np.float32)
    field[:, :, 200:800, 250:750] = peak
    return field


class FakeBirefNetSession:
    """One input, one output, logits — the shape the real artifact reports."""

    def __init__(self, logits: np.ndarray) -> None:
        self.logits = logits
        self.fed: dict[str, np.ndarray] | None = None

    def get_inputs(self) -> list[SimpleNamespace]:
        return [SimpleNamespace(name="input_image")]

    def get_outputs(self) -> list[SimpleNamespace]:
        return [SimpleNamespace(name="output_image")]

    def run(self, names: object, feed: dict[str, np.ndarray]) -> list[np.ndarray]:
        self.fed = feed
        return [self.logits]


def decode_mask(mask_png: bytes) -> np.ndarray:
    return np.asarray(Image.open(io.BytesIO(mask_png)).convert("L"))


# --------------------------------------------------------------------- availability truth


def test_availability_is_false_with_the_reason_when_weights_are_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(segment_module.WEIGHTS_DIR_ENV, str(tmp_path / "empty"))

    runnable, why_not = birefnet_available()

    assert runnable is False
    assert "BiRefNet weights are not on disk" in why_not
    assert str(birefnet_weights_path()) in why_not
    assert "not installed" not in why_not.lower(), "environment claims expire; file facts do not"


def test_availability_is_false_for_a_truncated_weights_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_artifact(tmp_path, monkeypatch)

    runnable, why_not = birefnet_available()

    assert runnable is False
    assert "bytes, expected" in why_not
    assert str(BIREFNET_BYTES) in why_not


def test_availability_requires_the_preprocessing_config(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    model_bytes = b"stub-onnx-artifact"
    install_artifact(tmp_path, monkeypatch, model_bytes=model_bytes, with_config=False)
    pin_to_stub(monkeypatch, model_bytes)

    runnable, why_not = birefnet_available()

    assert runnable is False
    assert "preprocessor config" in why_not


def test_availability_rejects_a_config_for_a_different_input_size(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    model_bytes = b"stub-onnx-artifact"
    install_artifact(tmp_path, monkeypatch, model_bytes=model_bytes, size=320)
    pin_to_stub(monkeypatch, model_bytes)

    runnable, why_not = birefnet_available()

    assert runnable is False
    assert "320×320" in why_not
    assert str(BIREFNET_INPUT_SIZE) in why_not


def test_availability_rejects_a_same_size_artifact_with_the_wrong_digest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    model_bytes = b"stub-onnx-artifact"
    install_artifact(tmp_path, monkeypatch, model_bytes=model_bytes)
    monkeypatch.setattr(segment_module, "BIREFNET_BYTES", len(model_bytes))

    runnable, why_not = birefnet_available()

    assert runnable is False
    assert "sha256" in why_not


def test_availability_is_true_only_when_every_piece_is_present(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    model_bytes = b"stub-onnx-artifact"
    install_artifact(tmp_path, monkeypatch, model_bytes=model_bytes)
    pin_to_stub(monkeypatch, model_bytes)

    runnable, why_not = birefnet_available()

    assert runnable is True, why_not
    assert why_not == ""


def test_availability_is_false_without_a_cpu_execution_provider(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_artifact(tmp_path, monkeypatch)
    monkeypatch.setattr(
        segment_module.ort, "get_available_providers", lambda: ["CoreMLExecutionProvider"]
    )

    runnable, why_not = birefnet_available()

    assert runnable is False
    assert "CPUExecutionProvider" in why_not


# --------------------------------------------------------------------- config + pixels


def test_input_size_was_verified_from_the_artifact_not_copied_from_u2net() -> None:
    assert BIREFNET_INPUT_SIZE == 1024
    assert INPUT_SIZE == 320
    assert BIREFNET_INPUT_SIZE != INPUT_SIZE


def test_preprocessing_is_config_driven(tmp_path: Path) -> None:
    """Distinct mean/std values prove they are read, not hardcoded to U²-Net's ImageNet pair."""
    config_path = write_config(
        tmp_path / "birefnet",
        mean=(0.1, 0.2, 0.3),
        std=(0.5, 0.25, 0.125),
        resample=2,
    )
    spec = _load_birefnet_input_spec(config_path)
    source = Image.new("RGB", (90, 70), (128, 64, 32))

    batch = _preprocess_birefnet(source, spec)

    assert batch.shape == (1, 3, BIREFNET_INPUT_SIZE, BIREFNET_INPUT_SIZE)
    assert batch.dtype == np.float32
    expected = (
        np.array([128, 64, 32], dtype=np.float32) / 255.0
        - np.array([0.1, 0.2, 0.3], dtype=np.float32)
    ) / np.array([0.5, 0.25, 0.125], dtype=np.float32)
    for channel in range(3):
        assert np.allclose(batch[0, channel], expected[channel], atol=1e-5)


def test_postprocess_applies_sigmoid_and_does_not_min_max_normalise() -> None:
    """zeros ⇒ sigmoid 0.5 ⇒ 128. A min-max normaliser would have made that background 0."""
    logits = np.zeros((1, 1, BIREFNET_INPUT_SIZE, BIREFNET_INPUT_SIZE), dtype=np.float32)
    logits[:, :, 200:800, 200:800] = 10.0

    mask, notes = _postprocess_birefnet(logits, (BIREFNET_INPUT_SIZE, BIREFNET_INPUT_SIZE))

    assert notes["output_semantics"] == "logits"
    assert notes["sigmoid_applied"] is True
    assert notes["degenerate"] is False
    assert notes["peak_restored"] is False
    assert mask[0, 0] == 128, "sigmoid(0) = 0.5 quantises to 128"
    assert mask[BIREFNET_INPUT_SIZE // 2, BIREFNET_INPUT_SIZE // 2] == 255


def test_postprocess_flat_logits_are_degenerate_not_an_invented_mask() -> None:
    flat = np.zeros((1, 1, BIREFNET_INPUT_SIZE, BIREFNET_INPUT_SIZE), dtype=np.float32)

    mask, notes = _postprocess_birefnet(flat, (64, 48))

    assert (mask == 0).all()
    assert notes["degenerate"] is True


# ------------------------------------------------------------------------- stage branch


def test_segment_birefnet_runs_the_1024px_logit_contract(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    model_bytes = b"stub-onnx-artifact"
    install_artifact(tmp_path, monkeypatch, model_bytes=model_bytes)
    digest = pin_to_stub(monkeypatch, model_bytes)
    session = FakeBirefNetSession(block_logits())
    monkeypatch.setattr(segment_module, "_load_session", lambda *args, **kwargs: (session, digest))

    result = segment(photo((480, 640)), SegmentBackend.BIREFNET)

    assert result.meta.backend == "birefnet"
    assert result.meta.device == "cpu"
    assert result.meta.seconds is not None and result.meta.seconds > 0.0
    notes = result.meta.notes
    assert notes["model_sha256"] == digest
    assert notes["input_size"] == BIREFNET_INPUT_SIZE
    assert notes["input_shape"] == [BIREFNET_INPUT_SIZE, BIREFNET_INPUT_SIZE]
    assert notes["providers"] == ["CPUExecutionProvider"]
    assert notes["network_calls"] == 0
    assert notes["output_semantics"] == "logits"
    assert notes["sigmoid_applied"] is True

    fed = session.fed
    assert fed is not None and "input_image" in fed
    assert fed["input_image"].shape == (1, 3, BIREFNET_INPUT_SIZE, BIREFNET_INPUT_SIZE)
    assert fed["input_image"].dtype == np.float32

    mask = decode_mask(result.mask_png)
    assert mask.shape == (640, 480)
    assert mask.max() == 255
    assert (mask == 255).sum() > 100, "matte() needs an opaque interior"
    assert ((mask > 0) & (mask < 255)).sum() > 50, "the mask must be soft, not a hard cutout"
    assert (mask[:20, :20] == 0).all(), "confident background is not garment"
    assert notes["mask_coverage"] > 0.0


# --------------------------------------------------------------- the real artifact (gated)


@pytest.mark.skipif(not _RUNNABLE, reason=f"BiRefNet artifact unavailable: {_WHY_NOT}")
def test_real_birefnet_produces_a_non_degenerate_mask_on_a_fixture() -> None:
    """The artifact's real contract: 1024px, config normalisation, logits, soft mask."""
    spec = _load_birefnet_input_spec()
    assert (spec.height, spec.width) == (BIREFNET_INPUT_SIZE, BIREFNET_INPUT_SIZE)
    assert spec.mean == (0.485, 0.456, 0.406)
    assert spec.std == (0.229, 0.224, 0.225)
    assert spec.resample == 2

    source_bytes = FIXTURE.read_bytes()
    source_size = Image.open(io.BytesIO(source_bytes)).size

    result = segment(source_bytes, SegmentBackend.BIREFNET)

    mask = decode_mask(result.mask_png)
    assert mask.shape == (source_size[1], source_size[0])
    assert result.meta.backend == "birefnet"
    assert result.meta.device == "cpu"
    notes = result.meta.notes
    assert notes["model_sha256"] == BIREFNET_SHA256
    assert notes["network_calls"] == 0
    assert notes["raw_logit_max"] > 1.0, "raw output is logits, not probabilities"
    assert notes["sigmoid_applied"] is True
    assert notes["inference_seconds"] > 0.0

    coverage = float((mask > 0).mean())
    assert 0.2 < coverage < 0.5, f"coverage {coverage:.3f} is not a plausible single garment"
    assert mask.max() == 255
    assert (mask == 255).sum() > 1000
    assert ((mask > 0) & (mask < 255)).sum() > 100
    assert (mask[:20, :20] == 0).all()

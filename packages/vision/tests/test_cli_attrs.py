"""Local document honesty: these synthetic tests never call a VLM or score accuracy."""

from __future__ import annotations

import io
import socket

import pytest
from PIL import Image

from packages.vision.attrs import ATTRS_PROVIDER_ENV
from packages.vision.cli import _attribute_document


@pytest.fixture(autouse=True)
def no_network(monkeypatch: pytest.MonkeyPatch) -> None:
    def trap(*args: object, **kwargs: object) -> None:
        raise AssertionError("offline attribute document attempted network access")

    monkeypatch.setattr(socket, "socket", trap)
    monkeypatch.setattr(socket, "create_connection", trap)


def synthetic_photo() -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (32, 32), (90, 130, 160)).save(buffer, format="PNG")
    return buffer.getvalue()


def test_explicit_stub_never_claims_measured_attributes(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(ATTRS_PROVIDER_ENV, "stub")
    result = _attribute_document(synthetic_photo())

    assert result["status"] == "UNMEASURED"
    assert result["provider"] == "stub"
    assert result["model_version"] == "stub:not-a-model"
    assert "test fixture" in result["reason"]
    assert "attributes" not in result
    assert "cost_usd" not in result
    assert "round_trip_seconds" not in result
    assert "prompt_tokens" not in result


def test_missing_real_provider_is_unmeasured_not_stub(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(ATTRS_PROVIDER_ENV, "http")
    for variable in ("SNAPLIST_VLM_BASE_URL", "SNAPLIST_VLM_MODEL", "VLM_API_KEY"):
        monkeypatch.delenv(variable, raising=False)

    result = _attribute_document(synthetic_photo())

    assert result["status"] == "UNMEASURED"
    assert "attributes" not in result
    assert "provider" not in result
    assert "cost_usd" not in result


def test_cli_keeps_image_artifacts_but_labels_stub_unmeasured(
    monkeypatch: pytest.MonkeyPatch, tmp_path, capsys: pytest.CaptureFixture[str]
) -> None:
    # Stub ONLY the segmentation stage with a known synthetic mask. This is a
    # wiring test, not segmentation inference or an eval/acceptance metric.
    import json
    from types import SimpleNamespace

    from packages.vision import cli, runtime
    from packages.vision.segment import SegmentResult
    from packages.vision.types import SegmentBackend, StageMeta

    monkeypatch.setenv(ATTRS_PROVIDER_ENV, "stub")
    monkeypatch.setattr(runtime, "probe", lambda: SimpleNamespace(backend=SegmentBackend.U2NET))
    photo = Image.new("RGB", (128, 128), (235, 235, 235))
    photo.paste((90, 130, 160), (24, 16, 102, 112))
    src = tmp_path / "synthetic.png"
    photo.save(src)
    mask = Image.new("L", photo.size, 0)
    mask.paste(255, (24, 16, 102, 112))
    buffer = io.BytesIO()
    mask.save(buffer, format="PNG")
    seg = SegmentResult(
        mask_png=buffer.getvalue(), meta=StageMeta(stage="segment", backend="synthetic_fixture")
    )
    monkeypatch.setattr(cli, "segment", lambda *_args: seg)

    dst = tmp_path / "out"
    assert cli.main(["--in", str(src), "--out", str(dst), "--prettify", "pass_through"]) == 0
    for name in ("cutout.png", "prettified.png"):
        assert (dst / name).is_file()
    attributes = json.loads((dst / "attributes.json").read_text())
    assert attributes["status"] == "UNMEASURED"
    assert "attributes" not in attributes
    assert "attributes.json (UNMEASURED)" in capsys.readouterr().out

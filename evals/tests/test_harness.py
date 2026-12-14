"""Smoke tests for the eval harness itself: it must run, and it must never invent numbers."""

import json
from pathlib import Path

from evals import UNMEASURED
from evals.run import TARGETS, Measurement, golden_state, main, render


def test_every_row_is_either_a_number_with_its_n_or_unmeasured() -> None:
    """The E0-T2 rule, checkable: no empty cells, no bare numbers without a fixture count."""
    report = render("all")
    assert report.count(UNMEASURED) >= len(TARGETS)

    measured = {"segmentation mean IoU": Measurement(0.9416, 17, "provisional", "note")}
    with_number = render("all", measured=measured)
    assert "0.9416 (n=17, provisional)" in with_number
    cells = [line for line in with_number.splitlines() if line.startswith("| ")]
    assert sum(1 for line in cells if UNMEASURED in line) == len(TARGETS) - 1


def test_a_measured_row_carries_its_provenance_and_a_caveat() -> None:
    measured = {
        "segmentation mean IoU": Measurement(0.9416, 17, "provisional", "algorithmic masks")
    }
    report = render("vision", measured=measured, notes=["measured on evals/golden-provisional"])

    assert "Where the measured numbers came from" in report
    assert "algorithmic masks" in report
    assert "measured on evals/golden-provisional" in report
    assert "n=17 measured, but the gate itself is E0-T5" in report


def test_golden_is_preferred_over_the_provisional_set(monkeypatch) -> None:
    """When Bert's photos land, the number must switch sets without a code change."""
    import tempfile

    import evals.run as run_mod

    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        for name in ("golden", "golden-provisional"):
            (root / name).mkdir()
            (root / name / "manifest.json").write_text(
                json.dumps([{"id": "a", "path": "photos/a.jpg", "mask_path": "masks/a.png"}])
            )
        monkeypatch.setattr(run_mod, "GOLDEN", root / "golden" / "manifest.json")
        monkeypatch.setattr(run_mod, "PROVISIONAL", root / "golden-provisional" / "manifest.json")
        assert run_mod.masked_set() == root / "golden"

        (root / "golden" / "manifest.json").write_text(json.dumps([{"id": "a", "path": "p.jpg"}]))
        assert run_mod.masked_set() == root / "golden-provisional"


def test_no_masked_set_means_unmeasured_with_a_reason(monkeypatch) -> None:
    import tempfile

    import evals.run as run_mod

    with tempfile.TemporaryDirectory() as tmp:
        monkeypatch.setattr(run_mod, "GOLDEN", Path(tmp) / "nope" / "manifest.json")
        monkeypatch.setattr(run_mod, "PROVISIONAL", Path(tmp) / "nope2" / "manifest.json")
        measured, notes = run_mod.measurements()

    # E2-T2 made a second stage measurable (prettify, off its own shipped fixtures), so "the
    # dict is empty" is no longer the same claim as "the segmentation row is missing". The
    # claim this test defends is unchanged: a missing masked set must not produce a number.
    assert "segmentation mean IoU" not in measured
    assert any("no masked set on disk" in note for note in notes)


def test_every_target_has_a_threshold_and_an_epic() -> None:
    for t in TARGETS:
        assert t.threshold, t
        assert t.epic.startswith("E"), t


def test_main_writes_a_report_and_exits_zero(monkeypatch) -> None:
    import tempfile

    import evals.run as run_mod

    # Deliberately not pytest's tmp_path: the pytest tmp root collides with the sandbox on
    # some machines, and the harness must not depend on the runner's scratch layout.
    with tempfile.TemporaryDirectory() as tmp:
        monkeypatch.setattr(run_mod, "REPORTS", Path(tmp))
        monkeypatch.setattr(run_mod, "measurements", lambda: ({}, []))
        assert main(["--suite", "vision"]) == 0
        written = Path(tmp) / "vision.md"
        assert written.exists()
        assert "UNMEASURED" in written.read_text()


def test_dev_gate_prints_the_banner_and_exits_zero(monkeypatch, capsys) -> None:
    """--allow-inconclusive is a dev gate: exit 0, but the output must say it is not a pass."""
    import tempfile

    import evals.run as run_mod

    with tempfile.TemporaryDirectory() as tmp:
        monkeypatch.setattr(run_mod, "REPORTS", Path(tmp))
        monkeypatch.setattr(run_mod, "measurements", lambda: ({}, []))
        assert main(["--suite", "vision", "--allow-inconclusive"]) == 0
    out = capsys.readouterr().out
    assert "GATE NOT EVALUATED — n=0. This is NOT a pass." in out


def test_gate_mode_refuses_without_measurement(monkeypatch, capsys) -> None:
    """The release gate must fail loudly: there is no measurement to release against."""
    import tempfile

    import evals.run as run_mod

    with tempfile.TemporaryDirectory() as tmp:
        monkeypatch.setattr(run_mod, "REPORTS", Path(tmp))
        assert main(["--suite", "vision", "--gate"]) == 2
    assert "RELEASE GATE NOT AVAILABLE" in capsys.readouterr().err


def test_pure_report_mode_keeps_the_terminal_clean(monkeypatch, capsys) -> None:
    """Report-only is not a gate: no banner on the terminal..."""
    import tempfile

    import evals.run as run_mod

    with tempfile.TemporaryDirectory() as tmp:
        monkeypatch.setattr(run_mod, "REPORTS", Path(tmp))
        monkeypatch.setattr(run_mod, "measurements", lambda: ({}, []))
        assert main(["--suite", "vision"]) == 0
    assert "GATE NOT EVALUATED" not in capsys.readouterr().out


def test_report_file_carries_the_banner_in_every_mode(monkeypatch, capsys) -> None:
    """...but the FILE does, because the file is what leaves this machine.

    QA pastes evals/reports/*.md into a handoff, a PR carries it, and months later it is the
    only thing anyone reads. A terminal that nobody saved cannot carry that warning.
    """
    import tempfile

    import evals.run as run_mod

    for argv in (["--suite", "vision"], ["--suite", "vision", "--allow-inconclusive"]):
        with tempfile.TemporaryDirectory() as tmp:
            monkeypatch.setattr(run_mod, "REPORTS", Path(tmp))
            monkeypatch.setattr(run_mod, "measurements", lambda: ({}, []))
            assert main(argv) == 0
            written = (Path(tmp) / "vision.md").read_text()
        capsys.readouterr()
        assert "GATE NOT EVALUATED — n=0. This is NOT a pass." in written, argv


def test_golden_state_is_honest_about_a_missing_manifest() -> None:
    state = golden_state()
    if state["present"]:
        assert int(state["entries"]) > 0
    else:
        assert state["entries"] == 0


def _u2net_runtime():
    from packages.vision.runtime import RuntimeInfo
    from packages.vision.types import SegmentBackend

    return RuntimeInfo(
        device="cpu",
        backend=SegmentBackend.U2NET,
        torch_available=False,
        hosted_available=False,
        reason="test double",
        notes=(),
    )


def _segment_note_with(monkeypatch, review_state, rows, tmp: Path) -> str:
    """Run `_measure_segmentation` against fixed rows and a fixed register summary."""
    import evals.run as run_mod
    import packages.vision.segment as segment_mod
    from evals.mask_provenance import ReviewState
    from evals.tools import seg_iou

    assert isinstance(review_state, ReviewState)
    golden = tmp / "golden"
    golden.mkdir()
    (golden / "manifest.json").write_text(json.dumps([{"id": "a", "mask_path": "masks/a.png"}]))
    weights = tmp / "weights.onnx"
    weights.write_bytes(b"stub")

    monkeypatch.setattr(run_mod, "masked_set", lambda: golden)
    # The harness now asks probe() which backend it would run, then checks *that* backend.
    monkeypatch.setattr(run_mod, "probe", _u2net_runtime)
    monkeypatch.setattr(segment_mod, "weights_path", lambda: weights)
    monkeypatch.setattr(
        seg_iou, "run", lambda _g: (rows, {"backend": "u2net", "device": "cpu", "n": len(rows)})
    )
    monkeypatch.setattr(seg_iou, "current_review_state", lambda: review_state)

    measurement, _notes = run_mod._measure_segmentation()
    assert measurement is not None
    return measurement.note


def _three_reviewed_rows() -> list[dict]:
    source = "ai-assisted:birefnet+point-reviewed"
    return [
        {
            "id": f"top-0{i}",
            "category": "top",
            "iou": 0.95 + i / 100,
            "pred_coverage": 0.4,
            "ref_coverage": 0.4,
            "seconds": 0.3,
            "mask": f"masks/top-0{i}.png",
            "mask_source": source,
        }
        for i in (1, 2, 3)
    ]


def test_the_harness_note_counts_entries_per_tier_not_source_names(monkeypatch) -> None:
    """Three rows sharing one `mask_source` are three masks in that tier, not one."""
    import tempfile

    from evals.mask_provenance import ReviewState

    with tempfile.TemporaryDirectory() as tmp:
        note = _segment_note_with(
            monkeypatch, ReviewState(20, 20, True, "SET"), _three_reviewed_rows(), Path(tmp)
        )

    assert "AI-assisted point-reviewed=3" in note
    assert "AI-assisted point-reviewed=1" not in note


def test_the_harness_note_follows_the_register_instead_of_asserting_unmet(monkeypatch) -> None:
    """The note once hardcoded 'U1 is UNMET (register 0/20 reviewed)' and outlived the fact."""
    import tempfile

    from evals.mask_provenance import ReviewState

    with tempfile.TemporaryDirectory() as tmp:
        met = _segment_note_with(
            monkeypatch, ReviewState(20, 20, True, "SET"), _three_reviewed_rows(), Path(tmp)
        )
    assert "the point-review register is 20/20 reviewed" in met
    assert "U1 is MET" in met
    assert "the hand-mask gate is closed" in met
    assert "U1 is UNMET" not in met
    assert "register 0/20" not in met

    with tempfile.TemporaryDirectory() as tmp:
        unmet = _segment_note_with(
            monkeypatch, ReviewState(0, 20, False, "UNSET"), _three_reviewed_rows(), Path(tmp)
        )
    assert "the point-review register is 0/20 reviewed" in unmet
    assert "U1 is UNMET" in unmet
    assert "the hand-mask gate stays open" in unmet
    assert "U1 is MET" not in unmet


def test_the_segmentation_note_names_the_mixed_photo_sources(monkeypatch) -> None:
    """10/20 golden masks are AI-generated; the mean must not read as real-photo evidence."""
    import tempfile

    from evals.mask_provenance import ReviewState

    rows = _three_reviewed_rows()
    rows[0]["photo_source"] = "synthetic:imagegen"

    with tempfile.TemporaryDirectory() as tmp:
        note = _segment_note_with(
            monkeypatch, ReviewState(20, 20, True, "SET"), rows, Path(tmp)
        )

    assert (
        "photo source: n=3: 2 real, 1 synthetic:imagegen" in note
    ), "the note must tally photos, not just masks"
    assert "synthetic entries are not real-photo evidence" in note


def test_segmentation_unmeasured_names_the_selected_backend(monkeypatch) -> None:
    """A missing artifact must name *which* backend probe() chose, not always u2net."""
    import tempfile

    import evals.run as run_mod
    import packages.vision.segment as segment_mod

    with tempfile.TemporaryDirectory() as tmp:
        golden = Path(tmp) / "golden"
        golden.mkdir()
        (golden / "manifest.json").write_text(
            json.dumps([{"id": "a", "mask_path": "masks/a.png"}])
        )
        missing = Path(tmp) / "missing-u2net.onnx"
        monkeypatch.setattr(run_mod, "masked_set", lambda: golden)
        monkeypatch.setattr(run_mod, "probe", _u2net_runtime)
        monkeypatch.setattr(segment_mod, "weights_path", lambda: missing)

        measurement, notes = run_mod._measure_segmentation()

    assert measurement is None
    assert "backend u2net selected by probe()" in notes[0]
    assert str(missing) in notes[0]


def test_a_birefnet_only_machine_measures_instead_of_demanding_u2net(monkeypatch) -> None:
    """The old check read the U²-Net file even when probe() had selected BiRefNet."""
    import tempfile

    import evals.run as run_mod
    import packages.vision.segment as segment_mod
    from evals.mask_provenance import ReviewState
    from evals.tools import seg_iou
    from packages.vision.runtime import RuntimeInfo
    from packages.vision.types import SegmentBackend

    rows = _three_reviewed_rows()
    backend = RuntimeInfo(
        device="cpu",
        backend=SegmentBackend.BIREFNET,
        torch_available=True,
        hosted_available=False,
        reason="mps available and BiRefNet is runnable",
        notes=(),
    )
    with tempfile.TemporaryDirectory() as tmp:
        golden = Path(tmp) / "golden"
        golden.mkdir()
        (golden / "manifest.json").write_text(
            json.dumps([{"id": "a", "mask_path": "masks/a.png"}])
        )
        monkeypatch.setattr(run_mod, "masked_set", lambda: golden)
        monkeypatch.setattr(run_mod, "probe", lambda: backend)
        # The U²-Net artifact is deliberately absent: on this machine BiRefNet is the
        # artifact that exists, and `segment()` would run.
        monkeypatch.setattr(
            segment_mod, "weights_path", lambda: Path(tmp) / "no-u2net-here.onnx"
        )
        monkeypatch.setattr(segment_mod, "birefnet_available", lambda: (True, ""))
        monkeypatch.setattr(
            seg_iou,
            "run",
            lambda _g: (
                rows,
                {"backend": "birefnet", "device": "cpu", "n": len(rows)},
            ),
        )
        monkeypatch.setattr(
            seg_iou, "current_review_state", lambda: ReviewState(20, 20, True, "SET")
        )

        measurement, _notes = run_mod._measure_segmentation()

    assert measurement is not None, "a runnable BiRefNet machine must not be refused"
    assert "backend birefnet" in measurement.note


def test_an_unrunnable_selected_backend_is_unmeasured_with_its_name(monkeypatch) -> None:
    import tempfile

    import evals.run as run_mod
    import packages.vision.segment as segment_mod
    from packages.vision.runtime import RuntimeInfo
    from packages.vision.types import SegmentBackend

    backend = RuntimeInfo(
        device="cpu",
        backend=SegmentBackend.BIREFNET,
        torch_available=True,
        hosted_available=False,
        reason="policy selected BiRefNet",
        notes=(),
    )
    with tempfile.TemporaryDirectory() as tmp:
        golden = Path(tmp) / "golden"
        golden.mkdir()
        (golden / "manifest.json").write_text(
            json.dumps([{"id": "a", "mask_path": "masks/a.png"}])
        )
        monkeypatch.setattr(run_mod, "masked_set", lambda: golden)
        monkeypatch.setattr(run_mod, "probe", lambda: backend)
        monkeypatch.setattr(
            segment_mod,
            "birefnet_available",
            lambda: (False, "BiRefNet weights are not on disk at /models/birefnet/model.onnx"),
        )

        measurement, notes = run_mod._measure_segmentation()

    assert measurement is None
    assert "backend birefnet selected by probe() is not runnable" in notes[0]
    assert "not on disk" in notes[0]


def test_rectify_n_is_the_count_behind_the_mean_and_states_exclusions(monkeypatch) -> None:
    """A case dropped by the ADR-011 weight guard must leave *both* the mean and the n."""
    import evals.run as run_mod
    from evals.metrics import rectify as rectify_metric

    stats = {
        "mean": 0.91,
        "median": 0.92,
        "worst": 0.90,
        "n": 9,
        "n_measured": 8,
        "n_unmeasured": 1,
        "n_passes_dod": 8,
        "max_corner_residual_px": 0.0,
    }
    meta = {"n": 9, "canvases": [(1200, 1600)], "quad_sources": ["alpha_bbox"]}
    monkeypatch.setattr(rectify_metric, "run", lambda _d: ([], meta))
    monkeypatch.setattr(rectify_metric, "summarise", lambda _scores: stats)

    measurement, notes = run_mod._measure_rectify()

    assert measurement is not None
    assert measurement.n == 8, "n must describe the mean, not the manifest"
    assert "1 of 9 manifest cases are excluded" in measurement.note
    assert "8 measured photographs" in notes[0]


def test_attrs_notes_state_the_photo_source_tally(monkeypatch) -> None:
    """All four attribute rows share the denominator, so all four carry its photo tally."""
    import tempfile

    import evals.run as run_mod
    from evals.metrics import attrs as attrs_metric

    rows = [
        {"id": "a", "photo_source": None},
        {"id": "b", "photo_source": "synthetic:imagegen"},
    ]
    stats = {
        "n": 2,
        "n_measured": 2,
        "n_failed": 0,
        "accuracies": {key: 0.5 for key in attrs_metric.METRIC_KEYS},
        "prompt_tokens_total": 0,
        "completion_tokens_total": 0,
    }
    with tempfile.TemporaryDirectory() as tmp:
        predictions = Path(tmp) / "attrs_predictions.json"
        predictions.write_text("{}")
        monkeypatch.setattr(run_mod, "ATTRS_PREDICTIONS", predictions)
        monkeypatch.setattr(
            attrs_metric,
            "run",
            lambda *_args: (rows, {"provider": "stub", "model": "stub"}),
        )
        monkeypatch.setattr(attrs_metric, "summarise", lambda _rows: stats)

        measured, notes = run_mod._measure_attrs()

    assert measured is not None
    tally = "photo source: n=2: 1 real, 1 synthetic:imagegen"
    for measurement in measured.values():
        assert tally in measurement.note
        assert "synthetic entries are not real-photo evidence" in measurement.note
    assert tally in notes[0]

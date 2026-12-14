"""E1-T1 — runtime probe: device + segmentation backend policy.

This module decides *which* segmentation backend a later `segment()` call will use,
and it says so out loud. It performs no network calls, imports no model weights and
never raises on a missing accelerator — a missing CUDA build is a logged fallback,
not an exception (docs/PLAN.md E1-T1 DoD).

Policy (in order; the first rule that fires wins):

1. **Explicit override** — `SNAPLIST_SEGMENT_BACKEND=birefnet|u2net|sam2_hosted`
   selects that backend and the reason says so. An *unknown* value raises:
   a typo'd override must never be silently swapped for a default, because "no
   silent model swap" cuts both ways.
2. **Hosted GPU available** — `MODAL_TOKEN_ID` + `MODAL_TOKEN_SECRET` both set.
   SAM 2.1 hosted is the contract primary (BRIEF.md); it runs on Modal's GPUs,
   so it is chosen regardless of the local device.
3. **Local accelerator as the policy gate** — torch sees `cuda` or `mps` **and** the
   local backend is actually runnable in this build (rule 3 used to check only the
   accelerator; see the regression note below). Local BiRefNet is the strongest local
   backend in the `segment.py` model order. The accelerator is a selection gate, not an
   execution claim: both local backends run through onnxruntime's CPU execution provider,
   so `RuntimeInfo.device` is `"cpu"` even when this rule fires (see the consequence note).
4. **CPU only** — the cheap backend (`u2net`), with a note saying quality will be
   lower. Never silent: the note travels in `RuntimeInfo.notes` and therefore into
   `StageMeta` and the eval reports.

**Rule 3 and the regression it caused.** Until E2-T2 round 2 this rule read "torch sees
cuda or mps ⇒ BiRefNet", on the assumption that an accelerator implies a runnable BiRefNet.
That assumption was invisible while torch was absent from the venv, and it broke the moment
torch was installed for the SDXL work: `probe()` started returning `birefnet` on this M4 Pro,
`segment()` refuses `birefnet` (no implementation, no weights), so **the default vision path
stopped working on a machine where nothing about vision had changed**. A policy that selects a
backend it cannot run is not a policy, it is a crash with a plausible reason attached. So rule
3 now asks `segment.py` — via `birefnet_available()`, which owns the answer — whether the
backend can run, and falls back to the cheap backend with the accelerator named in `notes`.

Consequence worth stating: `RuntimeInfo.device` describes what will actually execute the
model, not what hardware exists. When the fallback fires it is **`"cpu"`**, not `"mps"`,
because `u2net` runs under onnxruntime's CPU execution provider. The same is true when
BiRefNet *is* selected: it also runs on the CPU execution provider, so this rule reports
`device="cpu"` and puts the detected accelerator in `notes` as unused. A cost report that
says "mps" about a CPU-bound session is the same class of lie as the message this fix
removes; the accelerator is a policy gate, not an execution claim.

If torch itself is absent the device is reported as `cpu` (detection is impossible
without torch) and a note says exactly that — it does not pretend to know.

`probe()` is deliberately pure: same machine + same env ⇒ same answer, and the
whole policy is unit-testable without torch installed (see
`packages/vision/tests/test_runtime.py`).
"""

from __future__ import annotations

import os
from dataclasses import dataclass

from packages.vision.types import SegmentBackend, StageMeta

OVERRIDE_ENV = "SNAPLIST_SEGMENT_BACKEND"

_KNOWN_BACKENDS: frozenset[str] = frozenset(
    b.value for b in SegmentBackend if b is not SegmentBackend.UNMEASURED
)


@dataclass(slots=True, frozen=True)
class RuntimeInfo:
    """What the runtime decided, and why. `notes` is the audit trail."""

    device: str  # "cuda" | "mps" | "cpu"
    backend: SegmentBackend
    torch_available: bool
    hosted_available: bool
    reason: str
    notes: tuple[str, ...]

    def stage_meta(self, stage: str = "segment") -> StageMeta:
        """Carry the decision into the StageMeta that every stage must populate."""
        return StageMeta(
            stage=stage,
            backend=self.backend,
            device=self.device,
            notes={"reason": self.reason, "policy_notes": list(self.notes)},
        )


def _detect_torch() -> tuple[bool, str]:
    """(torch_present, device). Import-guarded: torch is not a hard dependency.

    Ordered cuda → mps → cpu. An mps probe can raise on some torch builds
    (older versions lack `torch.backends.mps`), and that is an absence of
    acceleration, not a crash.
    """
    try:
        import torch  # noqa: PLC0415 — deliberate: torch must stay optional
    except ImportError:
        return False, "cpu"
    if torch.cuda.is_available():
        return True, "cuda"
    try:
        if torch.backends.mps.is_available():
            return True, "mps"
    except (AttributeError, RuntimeError):
        pass
    return True, "cpu"


def _hosted_available() -> bool:
    """SAM 2.1 hosted runs on Modal, so the Modal token pair is the credential."""
    return bool(os.environ.get("MODAL_TOKEN_ID")) and bool(
        os.environ.get("MODAL_TOKEN_SECRET")
    )


def _birefnet_available() -> tuple[bool, str]:
    """`(runnable, why-not)` for the local accelerated backend. Delegated to `segment.py`.

    `segment.py` is where "which backends exist in this build" actually lives, so the policy
    must not keep a second copy of that fact: a duplicated capability flag is how rule 3
    managed to select a backend that raises. Imported lazily so this module stays importable
    without the onnxruntime stack — the probe is pure policy, the stage owns its capabilities.

    Import failure is reported as "cannot run", not raised: the DoD for this ticket is that a
    missing capability is a logged fallback, never an exception.
    """
    try:
        from packages.vision.segment import birefnet_available
    except Exception as exc:  # noqa: BLE001 - any import failure means "cannot run"
        return False, f"packages.vision.segment could not be imported ({type(exc).__name__})"
    return birefnet_available()


def _sam2_hosted_available() -> tuple[bool, str]:
    """`(runnable, why-not)` for hosted SAM 2.1. Delegated to `segment.py` for the same reason
    `_birefnet_available` is: the stage owns "which backends exist", and a second copy of that
    fact in the policy is how the probe ended up selecting a backend whose every call raises.
    """
    try:
        from packages.vision.segment import sam2_hosted_available
    except Exception as exc:  # noqa: BLE001 - any import failure means "cannot run"
        return False, f"packages.vision.segment could not be imported ({type(exc).__name__})"
    return sam2_hosted_available()


def _cheap_backend(
    *, device: str, torch_available: bool, reason: str, notes: list[str]
) -> RuntimeInfo:
    """The engine-of-last-resort decision, in one place so both fallbacks state it alike."""
    return RuntimeInfo(
        device=device,
        backend=SegmentBackend.U2NET,
        torch_available=torch_available,
        hosted_available=False,
        reason=reason,
        notes=tuple(notes),
    )


def probe() -> RuntimeInfo:
    """Detect the device and select the segmentation backend. Zero network calls."""
    notes: list[str] = []
    torch_available, device = _detect_torch()
    if not torch_available:
        notes.append(
            "torch is not installed: device detection is unavailable, reporting 'cpu'; "
            "no local accelerated backend can run in this process"
        )
    hosted = _hosted_available()

    override = os.environ.get(OVERRIDE_ENV, "").strip().lower()
    if override:
        if override not in _KNOWN_BACKENDS:
            raise ValueError(
                f"{OVERRIDE_ENV}={override!r} is not one of {sorted(_KNOWN_BACKENDS)}; "
                "refusing to guess — no silent model swap"
            )
        notes.append("explicit override wins over every automatic rule")
        if override == SegmentBackend.BIREFNET.value:
            runnable, why_not = _birefnet_available()
            if not runnable:
                # The override is honoured — the caller asked for a specific backend and an
                # override that gets silently swapped is exactly what this module refuses —
                # but the note says the stage will refuse, so nobody has to infer it.
                notes.append(f"this override will be refused by segment(): {why_not}")
        return RuntimeInfo(
            device=device,
            backend=SegmentBackend(override),
            torch_available=torch_available,
            hosted_available=hosted,
            reason=f"explicit override via {OVERRIDE_ENV}={override}",
            notes=tuple(notes),
        )

    if hosted:
        # Credentials are not a backend. This build has no hosted SAM 2.1 implementation —
        # `segment()` refuses SAM2_HOSTED unconditionally — so selecting it here made every
        # default-path call fail on any deployment that set MODAL_TOKEN_ID/SECRET for the
        # worker or CatVTON (the env vars exist for E5-T3/E4-T2, not for this stage). The
        # rule is now "runnable, not merely credentialed", the same correction rule 3 already
        # made for BiRefNet: ask whether the backend can actually run, never infer it from a
        # capability the process merely possesses.
        runnable, why_not = _sam2_hosted_available()
        if not runnable:
            notes.append(
                "hosted credentials present (MODAL_TOKEN_ID/MODAL_TOKEN_SECRET) but "
                f"SAM 2.1 hosted is not runnable: {why_not}; using a local backend"
            )
            hosted = False
        else:
            return RuntimeInfo(
                device=device,
                backend=SegmentBackend.SAM2_HOSTED,
                torch_available=torch_available,
                hosted_available=True,
                reason=(
                    "hosted GPU credentials present (MODAL_TOKEN_ID/MODAL_TOKEN_SECRET): "
                    "SAM 2.1 hosted is the contract primary"
                ),
                notes=tuple(notes),
            )

    if device in ("cuda", "mps"):
        runnable, why_not = _birefnet_available()
        if runnable:
            notes.append(
                f"{device} is the policy gate for rule 3, but BiRefNet runs through "
                "onnxruntime's CPU execution provider in this build; the accelerator is "
                "unused by this path and device is reported as 'cpu'"
            )
            return RuntimeInfo(
                device="cpu",
                backend=SegmentBackend.BIREFNET,
                torch_available=torch_available,
                hosted_available=False,
                reason=(
                    f"{device} available and BiRefNet is runnable: local BiRefNet is "
                    "the strongest local backend in the segment.py model order"
                ),
                notes=tuple(notes),
            )
        notes.append(
            f"{device} is present but BiRefNet cannot run in this build: {why_not}. "
            "Falling back to the cheap backend (u2net), which runs on the CPU — stated "
            "here, not silent"
        )
        notes.append(
            f"reporting device='cpu' because u2net runs on onnxruntime's CPU execution "
            f"provider; the detected accelerator is '{device}' and is unused by this path"
        )
        return _cheap_backend(
            device="cpu",
            torch_available=torch_available,
            reason=(
                f"{device} present but no runnable accelerated backend: cheap backend by "
                "policy, quality will be lower than BiRefNet"
            ),
            notes=notes,
        )

    notes.append(
        "no CUDA/MPS and no hosted credentials: selecting the cheap backend (u2net); "
        "segmentation quality will be lower — stated here, not silent"
    )
    return _cheap_backend(
        device="cpu",
        torch_available=torch_available,
        reason="cpu-only machine without hosted credentials: cheap backend by policy",
        notes=notes,
    )

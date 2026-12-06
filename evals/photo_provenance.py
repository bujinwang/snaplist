"""Photo-source provenance: real photographs versus AI-generated stand-ins.

`evals/golden/README.md` and `evals/golden/SOURCING.md` record Bert's 2026-11-12 ruling:
10 of the 20 masked golden entries are `photo_source: "synthetic:imagegen"`, and **no
accuracy number derived from those photos may be reported as real-photo performance**.
A mean printed without the tally therefore hides a material part of its own denominator.

This module is the single place that turns per-entry `photo_source` values into the
sentence a report must carry. It is pure stdlib and does no I/O: callers pass the rows
they already measured.

Rules:

* A value whose stripped, lower-cased form starts with ``synthetic`` is synthetic and is
  printed under its own label (e.g. ``synthetic:imagegen``).
* Every other value — including a missing field, because the 10 *real* web-sourced photos
  in the current local manifest carry no ``photo_source`` key — is reported as ``real``.
  A validator that requires the field can tighten that later; a report must not silently
  omit a synthetic entry while it waits.
* Whenever at least one entry is synthetic, the sentence ends with the consequence:
  ``synthetic entries are not real-photo evidence``.
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable, Mapping
from typing import Any, Final

REAL: Final[str] = "real"
SYNTHETIC_PREFIX: Final[str] = "synthetic"
SYNTHETIC_CAVEAT: Final[str] = "synthetic entries are not real-photo evidence"

__all__ = [
    "REAL",
    "SYNTHETIC_CAVEAT",
    "SYNTHETIC_PREFIX",
    "describe",
    "is_synthetic",
    "label",
    "normalise",
    "tally",
]


def normalise(value: Any) -> str:
    """Strip a `photo_source` value; a missing/blank value means `REAL`.

    The sceptical direction for masks is "unknown => machine". The same direction for
    photos is "unmarked => real", because the manifest labels the synthetic exceptions
    and leaves the real photographs alone; inferring something else would invent a
    provenance fact nobody recorded.
    """
    if value is None:
        return REAL
    text = str(value).strip()
    return text or REAL


def is_synthetic(value: Any) -> bool:
    """Whether a `photo_source` value claims an AI-generated photograph."""
    return normalise(value).lower().startswith(SYNTHETIC_PREFIX)


def label(value: Any) -> str:
    """The tally bucket for one value: its synthetic label, or the literal `real`."""
    text = normalise(value)
    return text if is_synthetic(text) else REAL


def tally(entries: Iterable[Mapping[str, Any]]) -> Counter[str]:
    """How many measured entries each photo-source bucket accounts for."""
    return Counter(label(entry.get("photo_source")) for entry in entries)


def describe(entries: Iterable[Mapping[str, Any]]) -> str:
    """`n=20: 10 real, 10 synthetic:imagegen — synthetic entries are not real-photo evidence`.

    Real entries are listed first (the order the example above uses), then synthetic
    labels alphabetically. The caveat is appended only when a synthetic entry is present:
    a wholly real set has nothing to qualify.
    """
    rows = list(entries)
    if not rows:
        return "n=0: no entries"
    counts = tally(rows)
    ordered = sorted(counts.items(), key=lambda item: (item[0] != REAL, item[0]))
    parts = ", ".join(f"{count} {name}" for name, count in ordered)
    sentence = f"n={len(rows)}: {parts}"
    if any(name != REAL for name in counts):
        sentence += f" — {SYNTHETIC_CAVEAT}"
    return sentence

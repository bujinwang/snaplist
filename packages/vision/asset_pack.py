"""Canvas-sized alpha and a transparent cutout — the two asset derivations the CLI and the job
pipeline both need.

Why these live here and not in `cli.py`
---------------------------------------
They were written inside the CLI (`_alpha_on_flat_canvas`, and the cutout block inline in `main`)
because the CLI was the only consumer. The pipeline is the second consumer, and a stage that
re-implements "prepare the alpha for the flat-lay canvas" will eventually disagree with the CLI
about the pass-through rule. Two implementations of one derivation is the same drift this project
has spent several tickets removing from prose; the fix is to have one.

`alpha_for_canvas` no longer rescales: `rectify()` returns the already-warped canvas alpha, and a
size mismatch is a caller bug (the resize was putting masks in the wrong geometry). The helper
survives for the byte-for-byte pass-through contract.

`cli.py` imports `cutout_png` now, so its output stayed byte-identical (asserted by comparing
hashes of `cutout.png` / `prettified.png` before and after the extraction).

Neither function writes a file and neither touches the network: bytes in, bytes out.
"""

from __future__ import annotations

import io

from PIL import Image


def alpha_for_canvas(alpha_png: bytes, flat_png: bytes) -> bytes:
    """Return `alpha_png` unchanged when it is already on `flat_png`'s canvas.

    Passing an already-correct alpha through **byte-for-byte** is part of the contract, not an
    optimisation: re-encoding an identical image would change the bytes for no reason.

    A *mismatched* size is refused, never rescaled. `rectify()` already returns the alpha warped
    onto the flat-lay canvas (`RectifyResult.alpha_flat_png`); resizing a photo-space alpha here
    would put the mask in a different geometry from the garment — the flat-lay's bbox is warped to
    fill the canvas while the resized mask stays where the bbox was in the photo — and
    `prettify()`'s wrinkle mask would then target the wrong region. So a mismatch is a caller bug:
    use the warped alpha from `rectify`.
    """
    with Image.open(io.BytesIO(flat_png)) as opened:
        flat_size = opened.size
    with Image.open(io.BytesIO(alpha_png)) as opened:
        alpha_size = opened.size
        if alpha_size == flat_size:
            return alpha_png
    raise ValueError(
        f"alpha_for_canvas(): alpha is {alpha_size} but the flat-lay canvas is {flat_size}; "
        "a photo-space alpha cannot be rescaled onto the canvas. Use the warped alpha returned "
        "by rectify() (RectifyResult.alpha_flat_png) instead."
    )


def cutout_png(photo: bytes, alpha_png: bytes) -> bytes:
    """The original photograph composited onto the matte: RGB with `alpha`'s L channel as alpha.

    The delta between the two images is the point — this asset exists so a seller can see what was
    removed. The alpha is used as-is (converted to L, not resized): a mismatched alpha is a bug in
    the caller, and rescaling it here would hide that.
    """
    with Image.open(io.BytesIO(photo)) as rgb:
        base = rgb.convert("RGB")
    with Image.open(io.BytesIO(alpha_png)) as alpha:
        base.putalpha(alpha.convert("L"))
    buffer = io.BytesIO()
    # Same encoder call the CLI used when it saved straight to `cutout.png`; the bytes are identical
    # because format-and-defaults are all that path ever supplied.
    base.save(buffer, format="PNG")
    return buffer.getvalue()

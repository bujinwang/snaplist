# Offline vision workstream — kickoff

Base: master `9018a19`. Scope: developer image/attributes CLI, synthetic unit tests only.
No live service, credentials, real seller photos, model downloads, provider calls or paid models.

## Source review and correction

- `runtime.py` chooses the named backend (explicit override, configured/runnable hosted
  SAM2, local BiRefNet when runnable, CPU U2NET fallback) and carries device/reason metadata.
  Local segmentation weights are a prerequisite, not downloaded by the pipeline itself.
- `segment.py` produces a soft mask; `matte.py` feathers its edge; `rectify.py` warps the
  alpha and garment onto one canvas; `prettify.py` defaults to classical cleanup, with
  explicit pass-through and conditional SDXL mode. No silent generative substitution.
- `attrs.py` resolves a config-selected extractor. Real HTTP results pass through schema,
  evidence and low-confidence safeguards; the CI stub returns a guaranteed fake record
  tagged `stub:not-a-model`. The provider choice is recorded in ADR-006; this pass
  does not re-verify or invoke that provider.
- Regression: the CLI previously classified *every returned schema-valid attribute object*
  as `status: measured`, including that fake stub. This could turn an explicit offline
  test into a misleading measurement or listing input. The CLI now reports
  `status: UNMEASURED`, records the fixture provenance and reason, and omits a production
  attribute object or metric fields when a stub was selected. Missing real provider
  configuration also remains UNMEASURED and leaves the image artifacts available.
  Contract types, model selection and API behavior are unchanged.
- Dedupe is separate (digest and perceptual/color gating); no changes there.
- Follow-up (other owners): inspect the eval collector's `status: measured` path and
  the worker's explicit test/stub persistence semantics; the current CLI fix is not
  a guarantee that downstream pipelines reject all fixtures. Keep VLM fixture-only
  evidence distinct from real predictions and require release gates to reject test output.

## Executed verification

Reused the existing local SnapList Python virtualenv; no installs or upgrades.

- Focused pre-integration test run (attrs + regression tests): 36 passed.
- Existing synthetic/offline package subset (attrs, matte, rectify, runtime, segment,
  BiRefNet unit tests, prettify; excluding real BiRefNet and SDXL inference tests):
  `196 passed, 1 skipped, 4 deselected, 1 xfailed in 20.20s`.
- Added synthetic CLI wiring test with a known fixture mask and actual local matting,
  rectification and pass-through. Final focused regression run:
  `3 passed in 0.48s`. The test explicitly refuses sockets and checks both image
  files and the UNMEASURED attribute document; no actual segmentation/VLM inference.
- Ruff on changed Python files: `All checks passed!`. Git diff check clean.

No full `make test` or real-image eval was run in this isolated workstream. The stated
parent scope excludes real photos, VTON work, provider/model runs, and other directories;
the integrator owns the full suite. New confidence, IoU, SSIM on real garments,
accuracy, cost, model latency and end-to-end seller latency: **UNMEASURED**. Synthetic
unit test elapsed time is not any of these measurements.

## Next command (offline)

From repo root: `python -m pytest -o addopts='' packages/vision/tests/test_cli_attrs.py packages/vision/tests/test_attrs.py -q`
using the project's existing Python 3.11 environment. Coordinate a separate approved
real-model/fixture evaluation and downstream worker/eval collector review before
claiming production listing readiness.

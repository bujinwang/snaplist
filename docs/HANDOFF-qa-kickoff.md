# SnapList independent QA kickoff — 2026-12-29

Baseline `9018a197e0f1ed8415e7b2b8ab523564a621c142` (`orchestrate/baseline-qa`). QA read BRIEF, PLAN, CONTRACTS, QA, the role prompt, Makefile, CI steps and existing API/worker test fixtures. This is an offline functional baseline, not launch approval or model-quality evidence. Only this handoff is changed.

## Environment and isolation (MEASURED)

- Apple Silicon Mac, CPython **3.11.15** from installed uv-managed interpreter, Node **22.23.4** from existing WorkBuddy runtime, pnpm **12.16.1** via its installed Corepack entrypoint with Node 22 (the ordinary ~/.local/bin/pnpm wrapper invokes Node 23; it was not used). CI pins Python 3.11, Node 22, pnpm 12.16.1 and uv 0.8.2; installed uv **0.13.5** was used, so exact CI uv-version parity is UNMEASURED. No global installs or tool upgrades.
- Isolated worktree .venv/node_modules only. `uv sync --locked --offline --python <installed-3.11>` first reported `Failed to download numpy==2.4.6` / cache-miss wheel; recovered via `uv sync --locked --python <installed-3.11>` with no inherited credentials. Only public package downloads needed for the locked environment occurred, no model download. NumPy 2.4.6, pytest 8.4.2 and FastAPI 0.115.14 observed. `pnpm install --frozen-lockfile --offline --ignore-scripts` succeeded: reused 1002, downloaded 0. Neither lockfile changed.
- Test commands executed under `env -i` with explicit local settings: `ENV=local`, `SNAPLIST_DB=:memory:`, temporary empty model/SDXL directories, temporary local storage directory, and dead-loopback HTTP(S)/ALL proxy with only localhost/testserver exempt. No inherited provider variables, payment keys, PG DSN or database host/name; no project .env present. Existing tests use fabricated credentials and test doubles. No `make test-pg`, `pg_setup.sh`, production DB, network model, Supabase, payment API, customer images, marketplace publishing or deployment.
- Existing repository fixture photos are used only by its checked-in tests; the manual vertical slice below uses an invented geometric JPEG, never a user's photo. Real segmentation/SDXL weights intentionally unavailable to this run.

## Local functional gates

`make contract lint test` using the isolated Node/Python setup. Actual contract/lint output:

```
['brand', 'category', 'colors', 'condition', 'confidence', 'defects', 'era', 'fit', 'keywords', 'material', 'measurements', 'model_version', 'needs_review', 'pattern', 'size_label', 'subcategory']
All checks passed!
apps/mobile lint$ tsc --noEmit
packages/shared lint$ tsc -p tsconfig.json --noEmit
packages/shared lint: Done
apps/mobile lint: Done
packages/shared test: # tests 81
packages/shared test: # pass 81
packages/shared test: # fail 0
packages/shared test: # skipped 0
apps/mobile test: # tests 203
apps/mobile test: # pass 203
apps/mobile test: # fail 0
apps/mobile test: # skipped 0
1186 passed, 11 skipped, 1 xfailed, 1 warning in 116.58s (0:01:56)
```

Exit 0 from the full make command. The warning is a Starlette TestClient deprecation: `The anyio.abc.BlockingPortal alias is deprecated, use anyio.from_thread.BlockingPortal instead.` The 11 skips and one expected failure are not passes; real-model and Postgres coverage were deliberately not enabled. The summary did not print individual skip/xfail reasons. No unexpected assertion failure occurred.

## Telemetry (gate behavior MEASURED; metric values UNMEASURED)

Created an independent empty SQLite DB in scratch using `SqliteRepository`; queried `SELECT count(*) FROM events` read-only = **0**. `make evals` against explicit scratch path and direct `.venv/bin/python -m evals.telemetry --since 7d --gate` returned:

```
Synthetic fixture count: 0
population=0 items (from 0 sellers)
backend=local-dev
GATE NOT EVALUATED — n=0. This is NOT a pass.
VERDICTS: PASS=0 FAIL=0 INCONCLUSIVE=8 DATA_UNAVAILABLE=0 REFUND_ATTRIBUTION=INTACT
Direct strict gate exit: 2
```

Dev evals command exited 0 due to `--allow-inconclusive`, not a pass. Each of prettify p50/p90, total tool time p50/p90, attr p90, export p90, fields mean/p90 was UNMEASURED (n=0<30); activation and export burst UNMEASURED. No production latency, actual seller behavior, tool-time claim, costs, VLM accuracy, segmentation quality, VTON or marketplace ingest success were measured. No zero-valued metric can be inferred from an empty database.

## First vertical slice — MEASURED synthetic functional wiring only

Manually exercised existing `apps/api/tests/test_pipeline_e2e.py` helpers, `TestClient`, `LocalStorage` and in-memory SQLite, using PIL-generated 240x280 fictional garment-like JPEG. The full-frame segmentation mask and `FakeExtractor` VLM were explicit test doubles; matte/rectify/classical prettify and real Node eBay mapper ran locally. This is a model-stub demonstration only, **not** the BRIEF/PLAN acceptance of real model quality or end-to-end seller performance.

```
SYNTHETIC WIRING ONLY: generated 240x280 fixture; segmentation full-frame stub; VLM FakeExtractor; classical downstream stages; no paid provider.
POST /v1/items 202 + signed local PUT 201; GET job 200 -> queued
Worker processed 1; GET job 200 -> done; model cost UNMEASURED (None)
GET item 200; two local asset URL records and fake-vlm-1 attributes
PATCH review 200; edited attributes persisted in the same item
POST eBay export JSON 200; CSV 1 listing row / 15 columns; seller still must supply ebay_category_id
POST eBay export Accept:text/csv 200; attachment only, no marketplace publication
```

The eBay supplied price fixture 1900 minor units rendered as 19.00; no real sale price or actual publish. Manual category remains explicitly required. API review attribute PATCH confirmed changed fictional size/subcategory persisted. This run did not exercise a physical mobile camera or a live seller. It left no production records.

## Next gates / ownership

- Integration lead: keep frozen contract/parity and fix any actual failing tests before merge; preserve explicit mock-only labels. CI pin mismatch is a toolchain note, not proof CI passes. Review separately a safe disposable Postgres test harness before any PG exercise. Existing `pg_setup.sh` can drop databases; never use ambient PG environment or real service.
- Vision: real model/quality and cost acceptance remain UNMEASURED, requiring separately approved inputs, licenced providers or local weights and measured samples. Do not download large weights or invoke paid providers as part of default tests.
- Mobile/product: physical-device flow, human review/copy quality, real seller timings and telemetry population UNMEASURED. No seller-facing <2-minute claim. eBay category/manual columns and actual upload compatibility require separate approved review, not publication in QA.
- Payment/infra: mock and local tests are not live billing or launch validation. No network/provider sandbox, Stripe account, Supabase, marketplace or paid service activation attempted.
- QA: repeat the exact environment-sanitized `make contract lint test` on the next reviewed commit; `make evals` for local gate behavior and strict gate only against a separately approved synthetic/authorized dataset. Release must not rely on downgraded empty telemetry. Production release readiness remains unverified.

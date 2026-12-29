# SnapList — offline MVP readiness and owner handoff

**Decision: GO for a private, synthetic demonstration; HOLD a customer beta,
hosted service, marketplace publication and all payment collection.**
The functional offline journey is now coherent. The next useful investment is
device and controlled provider validation, not another layer of mock proofs.

## 1. What is actually proven

This is an evidence snapshot, not a live GitHub/CI status claim. Reviewed
candidate `52e7bc8e19a934947676bca7c571f6a7ea19305e` is the PR #98 integration
candidate, based on last observed local `origin/master`
`43ee98f4090e5945f7745a5cff63f9afb9a007fe` (PR #97 merged).
Before relying on #98, confirm its exact head, green CI and merge against
current master. Do not re-label a candidate as deployed just because it passed.

| Boundary and revision | Evidence (synthetic/local) | Decision |
|---|---|---|
| Merged PR #93 `b49bec6` and preceding #91/#92 | Exact export selection, response metadata/CSV logical row validation, async selection and credential-resolved dispatch guards. These prevent sending/delivering stale selections where possible; cannot recall an already-sent request or OS action. | Functional guard verified, not production OS behavior. |
| Merged PR #95 `4ee5d78`, #96 `629962a` | Offline bundled Expo mock UI, 1280×900 and 390×844: keyboard navigation/shutter/selection, selected item and marketplace, honest image swatches, three local simulated export successes then blocked fourth, cap survives re-entry/reload, draft persistence. Zero camera/worker/CDN requests, outbound attempts, page errors or actual OS delivery. `strict_offline_release: PASS` is the **mock UI gate only**. | Demo ready. |
| Merged PR #97 `43ee98f` (slice `209647b`) | Fresh 390×844 scratch Expo Review/Export against actual FastAPI + temporary SQLite, two synthetic drafts. Actual PATCH 200, export 200, exact second item/CSV, event 202 and foreign export 404; clipboard deliberately denied. Completed fixture job/asset metadata was seeded, not uploaded or processed in this earlier slice. | Historical connected slice. |
| PR #98 candidate `52e7bc8` (actual harness `90740a1`; documentation correction `5dd7f0b`) | New browser action uses a generated 256×320 schematic JPEG in an explicit **test-only intake form**, sends actual create 202 / signed PUT 201, sees queued then done, fetches actual AssetPack 200. Real local worker handles three synthetic items with mask/extraction stubs. Source/derived SHA-256, owner/item binding and signed derived PNG retrieval verified. Unchanged app Review edits exact newly created item (PATCH 200), exports its single CSV row (200), matching signed PicURL and eBay condition ID 7000; actual export-clicked event 202 and foreign export denied 404. Denied clipboard produces honest failure, no delivered event; zero browser camera/worker/live-camera chunk or nonlocal/proxy requests and page errors. Twice passed at 390×844. | Candidate is a coherent connected offline **wiring** demo, not production capture. |

The latest targeted candidate verification was **239/239 mobile tests**,
**27/27 API export tests**, mobile TypeScript and repo-wide pinned Ruff,
locked cached Expo export and actual fresh Chromium fixture journey.
These counts refer to their specific suites, not a total CI suite. The
independent earlier [QA baseline](HANDOFF-qa-kickoff.md) on `9018a19` was
81 shared JS tests, 203 mobile tests, 1,186 Python passed, 11 skipped,
1 xfailed, one deprecation warning; it is **historical**, not a rerun on
this newer candidate. Skips and expected failures are not passes.

Keep these three levels distinct:

- **Unconfigured app / mock:** built-in fictional captures and swatches;
  local demo quota (not actual entitlement); no API, real camera or upload.
- **Connected scratch fixture:** a separate disposable browser form, not
  the shipped Capture screen. It uses one fixed generated JPEG, one
  allowlisted create/signed upload and exact fixture worker request, local
  synthetic identity and a small draft adapter. Review/Export are the
  actual app screens; processed images remain placeholders in Review.
- **Actual backend:** FastAPI routers, SQLite, signed local storage, actual
  JobWorker/state machine, matte/rectify/classical prettify/cutout and Node
  marketplace mapper really ran. Full-frame segmentation and FakeExtractor
  attributes are test doubles. This is not a real Supabase deployment,
  model quality result, autonomous listing, or production auth test.

## 2. Reproduce the offline demo (no real photos)

Use a clean checkout of the verified exact revision, existing locked cache
and **no project .env / provider keys / configured app.extra values**. Do not
install new tools or download model weights for this walkthrough. The
[mobile instructions](../apps/mobile/README.md) contain fuller commands;
the pinned local reference is Node 22.23.4, pnpm 12.16.1, Python 3.11
(3.11.15 used), cached Expo SDK 51, Python Playwright and compatible,
already-installed Chromium. Stop on a cache miss; don't improvise a live setup.

In a clean shell without ambient provider/payment/hosted service
configuration, from the repository root (paths below stand for existing
local executables):

```sh
set -e
pnpm --filter mobile... --filter @snaplist/shared... install \
  --offline --frozen-lockfile --ignore-scripts
pnpm --filter @snaplist/shared build
pnpm --filter mobile test
pnpm --filter mobile exec tsc --noEmit
/path/to/locked/api-venv/bin/python -m ruff check .

OUT=$(mktemp -d)
(
  cd apps/mobile
  NODE_PATH="$PWD/../../node_modules/.pnpm/node_modules" \
    EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1 CI=1 \
    node node_modules/expo/bin/cli export --platform web \
      --output-dir "$OUT" --max-workers 2
)
# Must report strict_offline_release: PASS (exit 0).
/path/to/playwright-python apps/mobile/test/offline-ui-acceptance.py \
  --dist "$OUT" --chromium-executable /path/to/existing/chromium
rm -rf -- "$OUT" # Only the just-created temporary output.

# After PR #98 is available at the exact reviewed revision:
# Must report connected_fixture_slice: PASS (exit 0).
/path/to/playwright-python apps/mobile/test/connected-fixture-acceptance.py \
  --api-python /path/to/locked/api-venv/bin/python \
  --node /path/to/pinned/node --chromium /path/to/existing/chromium
```

The mock runner starts fresh at desktop and phone viewports. Follow the
sample Capture → Review second item → select Export marketplace → export
and see exactly three simulated successes before the demo cap. It asserts
the cap remains after reload. The connected runner automatically opens the
generated-item form, clicks **Use generated fixture**, observes upload and
processing, opens **Review generated item**, changes condition to poor,
exports and verifies **CSV from the server** and an intentionally denied
copy. To capture private fictional screenshots, pass
`--evidence-dir /path/to/empty-private-directory` to the connected runner.
Its backend uses sanitized process environment, temporary SQLite/storage,
ephemeral loopback-only HTTP bridge and exact fixture routes; both runners
deny external browser requests, use an isolated browser profile and prevent
real OS delivery. Neither is an OS-wide network sandbox or a deployed service.
The connected runner tears down its temporary source, storage and server.
Never use the scratch form, synthetic identity or bridge in a real deployment.

## 3. Remaining release gates

| Gate / owner | Required evidence before advancing |
|---|---|
| **Device & production capture — mobile/QA (P0)** | With owner-approved hardware/dev build, use an expressly authorized clean test garment or generated file, not customer images. Test native camera/library permission grant/deny, retake, batch, crop/orientation, offline/reconnect/retry, actual upload/poll/delete, real processed image rendering, navigation/account changes, accessible controls and actual user-controlled share/clipboard with exact bytes. Verify secure local storage and no false delivered event. Native camera/static guards are not device tests; configured live web's SDK camera/QR CDN remains a separate privacy/release hold. |
| **Identity & storage — backend/QA (P0)** | Owner-approved disposable Supabase project or isolated local stack only; independently review fail-closed config, migrations and RLS before use. Exercise real anonymous sign-in, upgrades/merge, token refresh/revocation/signout, two distinct test accounts (including stale sessions), resource, job, storage/signed URL and export isolation, retention/delete and quota concurrency. Synthetic local-dev UUID/foreign-404 is not provider-backed auth or account isolation. No production DB, ambient PG variables, destructive setup scripts or real records. See [session ADR](ADR-003-anonymous-session.md), [runbook](RUNBOOK.md). |
| **Real model/image quality — vision/product (P0)** | Obtain separate consent for test-image provenance, local model weights or named provider, data destination, budget and retention. Run the existing approved golden/rubric workflow on licensed/authorized test garments, review actual segmentation, cutout/prettify/defect fidelity, attribute confidence and abstention; record model versions, hardware, failures, sample sizes, latency and actual cost. Do not extrapolate from fictional masks/labels or interpret null cost as free. Hold optional VTON/on-model until its own quality, consent/release and store/IP gates pass. See [QA](QA.md), [evals](../evals/README.md), [legal](LEGAL.md), [store risk](APPSTORE-RISK.md). |
| **Marketplace & seller experience — product/growth/QA (P0)** | eBay CSV mapping and exact row/PicURL proved; template version and item-specific spelling not fully verified, category and seller price may require manual entry, loopback signed URL cannot be consumed externally. Verify current primary templates and manual fields; choose seller region, test authorized sandbox/draft import and accessible image URLs without auto-publication. Poshmark/Vinted are copy/paste assists, not verified bulk import. No actual marketplace API write, listing or sales claims. See [export guide](EXPORT.md). |
| **Metrics — QA/product (P0)** | Actual model quality, real seller latency, tool-time, cost, activation and conversion remain **UNMEASURED** for this demo. Historical empty real-telemetry population: n=0, strict gate exit 2, 0 pass / 8 inconclusive; mock/fixture event 202 is not real usage evidence. Apply existing [measurement contract](PLAN.md), [metrics](METRICS.md), and strict `make evals-strict` to authorized representative data (n≥30 per gate and completeness rules); report failures and excluded data honestly. No <2 min/item, accuracy, savings, throughput or pricing claims based on demo timing. |
| **Stripe & paid entitlement — backend/owner (HARD HOLD)** | Do not configure provider or activate billing. Current Checkout/webhook implementation deliberately refuses even apparently valid configuration. Requires durable per-seller reservation, authoritative session/subscription/account/price binding, event ordering/reconciliation, separate DB capability and mode checks, idempotency/concurrency/refund controls and independent review. Then a separately authorized nonproduction payment exercise before any paid launch. A local demo cap, fake Pro or synthetic refusal test is not paid readiness. `billing_activation_ready: false`; overall readiness is intentionally false. No flag bypass. See [billing hold](../apps/api/BLOCKED.md), [runbook](RUNBOOK.md), [backend handoff](HANDOFF-backend.md), [billing ADR](ADR-005-v1-scope-and-billing.md). |

## 4. Practical handoff and next decision

1. **Done now:** hand over the private offline walkthrough; integrate #98 only
   after exact reviewed head/CI confirmation. Record the commit and the
   actual PASS output. Freeze this acceptance scope unless a regression
   appears; no more mock-only proof increments for their own sake.
2. **Request one owner decision:** approve a local iOS/Android test-device
   session (or simulator where appropriate), specific device/build target
   and synthetic/authorized test input. No App Store/TestFlight/EAS
   distribution or external upload is implied. Mobile lead drives the
   capture → real API upload → rendered Review → actual OS export path;
   QA verifies the failure branches. If the native path needs real auth or
   model processing, stop at that boundary and obtain the next approvals.
3. **Separate approvals:** an explicitly isolated auth/storage environment;
   model/weight/provider selection, privacy, licensed test set and capped
   spend; then authorized marketplace draft validation. Backend/vision/
   mobile specialists can work independently while QA owns cross-boundary
   acceptance. Do not reuse a real customer account or production service.
4. **Release review (not authorized here):** after P0 device/identity/
   vision/export/metrics evidence, owner checks privacy/deletion, store
   policies, monitoring, rollback, support and exact CI on candidate.
   Start with a narrowly authorized nonpaid pilot only if the backend
   readiness/activation architecture is separately reviewed and appropriate;
   never override the current false readiness to deploy. Paid launch remains
   blocked until Stripe's hard hold is removed through reviewed design,
   implementation, reconciliation and explicit payment authorization.

**Recommended next action:** show this offline demo and ask for the specific
device/authorized input for one practical native session. If that approval
isn't available, stop at the offline readiness handoff rather than silently
activating real services or generating another fixture milestone.

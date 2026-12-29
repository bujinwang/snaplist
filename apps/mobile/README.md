# apps/mobile

Expo SDK 51 / React Native scaffold. Owned by the **mobile** role — E6 in `docs/PLAN.md`.

**Status: E6-T1 done** — app shell, Capture/Review router, anonymous Supabase auth (mock fallback),
and the analytics emitter (frozen vocabulary) are implemented. `Capture` and `Review` screens are
placeholders; E6-T2/T3 build the real flows. The web landing page is a separate scaffold in
`apps/web` (E7-T5).

Run from the repo root (pnpm workspace):

```bash
pnpm install                          # once; note registry may refuse tarballs — see HANDOFF-mobile.md
pnpm --filter mobile lint             # tsc --noEmit, the gate
pnpm --filter mobile web              # renders in a browser, useful for design review
pnpm --filter mobile start            # expo dev server (needs a device or simulator)
```

`API_BASE` comes from `app.json` `extra` via `expo-constants`, never a hardcoded string. With
`API_BASE` unset the app runs in **mock mode**: every screen renders with fixture data and analytics
is a no-op sender, so design review needs no backend.

`index.ts` is the entry point instead of `expo/AppEntry.js` because pnpm hoists `expo` to the
workspace root and AppEntry's `../../App` import would resolve outside the app.

### Export request lifetime (local safety regression)

Export now holds one in-memory request lease across screen navigation and
remount, not just a button-local busy flag. Leaving Export or changing its
explicit draft invalidates the original request synchronously; a queue
commit that changes the selected garment, its attributes/assets, server/job
binding or readiness also invalidates it, even if the old value is restored
before the response returns. A changed local account invalidates the outcome.
New export attempts wait until the previous promise settles. Once the local
intent is invalidated, its server response cannot initiate share/clipboard
delivery or mark the changed selection as successfully exported. Visible CSV,
errors and quota walls are scoped to the matching local intent, including a
completed quota outcome after a same-screen selection change.

Already-sent server requests and OS share/clipboard operations cannot be
recalled by this UI. Their potentially completed effects are not counted as
a current export success after invalidation; the seller may need to inspect
any share or clipboard already initiated. This is conservative client-side
presentation/request safety, not server cancellation, backend idempotency,
account isolation, delivery auditing or actual marketplace-file validation.

The guarded export waits for asynchronous credentials and checks the same
local selection, AuthProvider-observed user ID and captured auth source again
synchronously just
before invoking fetch. A changed/missing source, source reconfiguration
(including restoration), or known local user-ID mismatch fails closed: no
new POST, share/copy, server preview or delivered event (an attempted tap still
records the click). The source is paired with
the resolved credentials only for this guarded path; ordinary endpoints and
wire payloads are unchanged. A request already handed to fetch or native
delivery cannot be recalled; after dispatch, the existing local intent fence
still governs response delivery. This is not an actual Supabase session-event
subscription, a monotonic user-identity epoch, or verification that a token
belongs to an observed identity; provider-side and unobserved identity
changes still require separate integration testing. Server-side authentication,
ownership, request idempotency and account isolation remain release gates.

The live **single-item** response is checked at runtime before any new native
share/clipboard action, delivered event or server CSV preview. The exact
response metadata must name only the requested server item at zero-based
data-row index 0, have no refusals, and include the required string arrays.
The CSV must have a nonempty, distinct-column header and one nonempty logical
data record of matching width, with valid quoted-field escaping. The parser
handles quoted commas, doubled quotes, embedded LF/CRLF and a terminal record
delimiter; it refuses malformed quotations, extra/blank data records and
mismatched column counts. A malformed success response gives only a generic
failure, not its IDs, metadata or CSV. Valid bytes are preserved verbatim.

This proves metadata reconciliation and structure only: the file can still
contain a wrong garment's data if the server falsely labels it with the
requested ID. The client does not independently verify server auth, source-cell
integrity or marketplace uploadability. Exact marketplace header text is
mapper-owned, may evolve, and some templates are explicitly unverified
(CONTRACTS §5); the local guard does not duplicate or claim those headers.
Backend response and account integrity and marketplace-file validation remain
separate integration gates.

A request that never settles remains locked for that in-memory session.
The local CSV preview is expressly an illustration, not a verified live
marketplace file; mock mode simulates only and writes/publishes nothing.

Verification: pinned Node 22.23.4/pnpm 12.16.1 locked offline install; full
mobile tests and TypeScript check. Deferred client/delivery test doubles
exercise navigation/re-entry, duplicate press, changed and restored garment,
stale success/error and actual prior delivery completion. Deferred credential
fixtures verify local route invalidation, known user mismatch, source replacement/
restoration and stale source before dispatch using the actual API client with a
recording fetch double (no real network). Structural response
fixtures and the real shared CSV writer (compiled locally) check metadata and
logical-row guards without a live export. Pure tests plus
screen-wiring checks do not exercise React Native on a device or real OS
share/clipboard behavior. No live backend, real photos, external services or
marketplace publication used.

### Built Expo web mock acceptance (offline, synthetic only)

A browser acceptance check now exercises the actual bundled mobile entry point
rather than just the pure helper and static screen tests. Use the existing
cached toolchain (Node 22.23.4 / pnpm 12.16.1; no dependency changes). Confirm
that `apps/mobile/app.json` has empty API, Supabase and checkout configuration.
Do not point this check at a live build.

From the repository root:

```sh
pnpm --filter mobile... install --offline --frozen-lockfile --ignore-scripts
cd apps/mobile
OUT=$(mktemp -d)
NODE_PATH="$PWD/../../node_modules/.pnpm/node_modules" \
  EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1 CI=1 \
  node node_modules/expo/bin/cli export --platform web --output-dir "$OUT" --max-workers 2
# Requires Python Playwright and an already installed compatible Chromium.
# An explicit local executable is useful if the installed Playwright expects
# a different bundled browser revision; do not download a browser for this run.
python test/offline-ui-acceptance.py --dist "$OUT" \
  --chromium-executable /path/to/already-installed/chromium
```

The initial locked install used 1,001 cached packages, zero downloads, and
no lifecycle scripts. pnpm 12's isolated install left `expo-asset` in the
virtual hoisted store, not directly resolvable from Expo's Metro config.
The temporary `NODE_PATH` above resolved that already locked/cached dependency
and allowed the static SDK 51 web export, without changing tracked dependencies
or Metro config. Nothing was deployed.

The script binds a static file server and a non-forwarding denying browser
proxy to ephemeral **127.0.0.1** ports only. A separate browser request gate
blocks every non-local app origin, service workers are disabled, browser
background networking/DNS is restricted and the browser profile is fresh.
No real camera acquisition or clipboard/share write can occur: the test
substitutes denying browser APIs, and fails if the simulated export invokes
them or triggers a download. No real photo, account, billing, model, API or
marketplace is used. An optional `--screenshots-dir` records fictional UI
screenshots privately outside the app source. The strict acceptance result
exits nonzero when remaining release gaps are observed; it does not hide an
external request attempt just because the flow otherwise completes.

**Observed on b49bec6984ffd62e114db88a7c25f0ee95942e09:**

- Built web presentation journey **passed** in fresh desktop (1280×900)
  and phone-sized (390×844) Chromium contexts. Three successful built-in
  fictional captures (allowing simulated failures), a fourth locally saved
  but quota-blocked capture, disabled Export until an explicit choice among
  multiple items, Review's second item routing to matching CSV title/category/
  condition, actual keyboard-triggered simulated export, no file/clipboard/
  share/download, and the mock export cap wall were observed. Draft IDs and
  the blocked item remained after a browser reload. No horizontal page
  overflow was observed at the checked Export view. Browser storage was read
  only to verify the app's own fresh synthetic drafts; no fixture state was
  inserted directly.
- **Strict offline release blocked:** the pinned Expo Camera SDK 51 web
  QR scanner module initializes a worker at import time and attempts to load
  `https://cdn.jsdelivr.net/npm/jsqr@1.2.0/dist/jsQR.min.js`, even with a demo
  camera and no barcode request. Both initial/reload attempts per viewport
  (four total) were intercepted and aborted; the worker emitted a corresponding
  `importScripts` error. Non-forwarding proxy saw no external connections;
  no other app outbound or uncaught page errors were observed. Do not make a
  blanket offline-ready claim; separately review a camera/module or approved
  local-dependency architecture rather than weakening the network gate.
- **Accessibility gaps:** shell navigation and shutter were click targets
  without button roles on web. Existing Export buttons supported keyboard
  activation, but selected-item styling was not surfaced as
  selected/pressed ARIA state; marketplace selection ARIA was not independently measured. Review image boxes are color swatches but
  read only "Original"/"Prettified"; explicitly label placeholders in a
  separately reviewed UI correction. These observations are not a full
  accessibility audit or native device certification.
- **Mock accounting gap:** the illustrated export cap was enforced within
  an Export screen visit but reset after navigating away and re-entering
  without reload. It is not a production entitlement or billing validation.
  No subscription was attempted. Actual usage, charge-once behavior and
  entitlement enforcement remain separate backend integration requirements.

The equivalent locked mobile Node suite passed 231/231 and TypeScript passed.
This acceptance addition changes no application behavior, frozen contract,
provider, real-device build, deployment or marketplace behavior.

### Explicit browser mock camera boundary

The offline acceptance observation above was the **pre-fix** result. The
SDK 51 camera dependency initializes its web QR worker at evaluation time,
even before a user asks to take a photo. The platform boundary now prevents
that side effect in explicit web mock mode (`API_BASE` unset), without
patching installed packages, changing package versions, or disabling native
capture.

- The shared Capture UI consumes a small camera port and preserves the
  existing actual shutter, preview, permission handling and torch behavior.
- The default/native boundary statically re-exports `LiveCameraBoundary`,
  which statically imports the real `expo-camera` API. Metro therefore
  retains the real native module graph. The native static guard now tests
  this explicit path as well as `takePictureAsync` and `enableTorch`.
- Metro selects `CaptureCameraBoundary.web.tsx` in a web build. Empty API
  configuration returns a stable explicit demo camera port (no real camera,
  no permission request, no photo, no image upload) before loading the SDK
  module. Configured live web loads the same real adapter only when
  Capture is entered, via a fixed literal Metro-resolvable lazy
  `import()`, not a runtime dependency name lookup. The mobile-only noEmit
  TypeScript configuration explicitly enables ESNext module syntax for
  this dynamic import; Metro/Babel still performs actual bundling. The
  existing no-require and dynamic-require guards remain intact.
- Configured live web still uses the SDK's original web implementation;
  its QR-worker CDN dependency and live camera/privacy behavior remain a
  **release hold** pending independent review. Toggling the existing
  simulated network state on a *configured live* web deployment does not
  change its actual camera implementation. Native real-device camera
  behavior was not tested here.

Verification on this candidate: locked cached Node 22.23.4 / pnpm 12.16.1
install (1,001 reused, zero downloaded), offline SDK 51 static web export,
full mobile tests and TypeScript. Real built app entry-point acceptance
at 1280×900 and 390×844 in fresh browser contexts and after reload reports
`offline_camera_boundary: PASS`: zero live-camera chunk requests, zero camera acquisition calls, zero Worker
constructions, zero blocked outbound requests, zero proxy attempts, zero
worker/JS page errors, and the same fictional capture/review/export/quota/
persistence journey passed. The existing non-forwarding loopback proxy and
nonlocal request block stayed in force; no actual camera or provider
was contacted. The script now counts camera/worker activity explicitly.

Overall `strict_offline_release` correctly remains **BLOCKED** (exit 1) for
the independent navigation/shutter semantics, selected-item ARIA state,
placeholder labels, and demo export cap remount gaps previously observed.
Those are not altered by this focused fix. This result applies only to the
fully unconfigured mock build tested above, not a deployed live web/native
build, real image processing, marketplace upload or billing readiness.

### Offline demo accessibility and persistent illustrative export cap

The remaining targeted mock-web acceptance gaps above were addressed in a
separate UI change. Shell navigation and the shutter are labelled buttons with
keyboard activation; the browser mock shutter visibly says **Capture sample
item** and continues to use no camera. The two mutually exclusive Export
pickers now expose radio-group and checked semantics, with descriptive item
labels. Web uses one tab stop per group, Enter/Space and directional arrow
selection/focus, including wrap-around/disabled-option handling; native
Pressable actions are retained. Review's side-by-side panels are labelled
**placeholders**, both visibly and in accessible image names. Mock mode states
that they are color swatches, not photographs or generated images. Configured
live mode also clearly states that these panels do not contain actual photos
or processed images; real image loading is not implemented by this change.

The free **demo** export counter now lives in the existing local AsyncStorage
implementation under its own versioned `snaplist.demo.export-count.v1`
record, separate from the draft array and real usage/billing. Its only fields
are version and an integer count 0–3. One provider serializes demo
completion writes; usage is hydrated before free simulation is enabled,
and a success is shown only after the local write succeeds and its selection
lease is still current. Missing storage on first run means zero; corrupt,
unavailable, or failed storage refuses further simulation instead of
silently replenishing the cap. The same cap survives route re-entry and
reload within the local demo profile. A local simulated Pro upgrade is
session-only, does not charge anything or alter the persisted free counter,
and the paywall explicitly states no payment or subscription is created.
If navigation invalidates a lease while its local write is already underway,
the committed demo count may still be consumed but no stale success is shown.
This local count is not a billing/entitlement calculation, does not enforce
cross-tab or cross-device concurrency, is not keyed by real identity, and
is never initialized/read/written by the configured live path. Live usage
and API requests are unchanged.

Verified with Node 22.23.4 / pnpm 12.16.1 cached locked install, the full
mobile Node suite, TypeScript, repository-wide pinned Ruff and the offline
SDK 51 static web export. The actual built-entrypoint acceptance now uses
positive assertions for shell/shutter/export keyboard actions, explicit
item and marketplace checked states and arrow focus, accessible/visible
placeholder wording, no automatic selection of multiple items, exact
Review-to-second-item CSV, three simulated successes followed by a blocked
fourth, blocked re-entry and reload, and draft persistence. At 1280×900 and
390×844, the fully unconfigured mock build reports
`strict_offline_release: PASS` (exit 0), with no worker/live-camera chunk,
camera call, outbound request/proxy attempt, JS error or OS/file delivery.
The same strict loopback network controls were kept and no real photos,
providers, accounts or payments used. This is a targeted synthetic browser
gate, not a WCAG audit, real native camera/OS/share test, live web camera
approval, actual billing, marketplace upload or production release.

### Connected synthetic browser-to-API fixture (test-only)

The connected acceptance slice exercises browser-generated intake (test-only
form) and the actual mobile Review and Export screens against the actual FastAPI routers, temporary SQLite repository and
compiled shared TypeScript marketplace mapper. It does **not** switch the
production app into a fixture mode or change any frozen wire contract. It
uses generated schematic JPEGs only, no real photo, camera, real AI model,
provider, account, marketplace, payment or general-purpose network service.

Run from a locked, cached isolated checkout using the existing Node 22.23.4 /
pnpm 12.16.1, locked Python 3.11 backend environment, and an already installed
Python Playwright and compatible Chromium:

```sh
pnpm --filter mobile... --filter @snaplist/shared... install \
  --offline --frozen-lockfile --ignore-scripts
pnpm --filter @snaplist/shared build
/path/to/existing/playwright-python apps/mobile/test/connected-fixture-acceptance.py \
  --api-python /path/to/locked/api-venv/bin/python \
  --node /path/to/pinned/node \
  --chromium /path/to/already-installed/chromium
```

Optional `--evidence-dir /path/to/empty/private-directory` captures two
fictional screenshots (intake and denied delivery), without persisting the
fixture build or service.

The runner constructs a disposable scratch copy of the actual Expo mobile
source and adds only a visible **Generated image fixture (no real AI)** title, an initial
Review route (so configured web never loads the live camera), and an ephemeral
loopback API origin in the copied app configuration. It refuses a non-empty
baseline API/provider configuration; the tracked production source/config
is never edited. Metro's cache is isolated in that run's private temporary
directory and cleared there because a previous transform can otherwise
embed an earlier fixture port. The runner confirms that the compiled bundle
contains the exact current origin before launching its browser, and cleans
up the scratch build and backend process afterward.

The test backend runs in a separate sanitized environment with a temporary
HOME/storage directory, explicit local settings, an in-memory SQLite
repository, and no provider credentials. A loopback-only standard-library
HTTP bridge admits only the fixture's synthetic local-developer header and
explicit Review/Export/usage/event routes, one new item create, its exact
signed upload URL, its item/job read routes, and one exact post-upload fixture
worker request. It dispatches actual API calls to the in-process FastAPI
TestClient. This is a test fixture, **not real authentication, a deployment
method, or a general backend network service**. Preparation creates an owned
comparison item and a foreign item; the foreign export attempt returns 404.
Before any user action, the browser opens a separate test-only
`fixture-intake.html` form (included only in the disposable build), displays
the deterministic generated schematic navy tee JPEG, labels it synthetic and
explains that no real model metrics are measured. Clicking **Use generated
fixture** downloads only that fixed JPEG from the same loopback origin,
calls the actual item create API (202), reads queued status, PUTs the exact
JPEG to the returned signed URL (201), and explicitly invokes the local
test-only worker trigger. The bridge refuses another item creation,
nonmatching upload bytes/URL, or a repeated/wrong processing request. The
worker cannot claim the queued job before upload. The browser reads actual
done status and AssetPack from the production API. The test form appends
the new item's completed draft from those responses to the synthetic local
draft adapter; **Review generated item** opens the unchanged actual Review
screen. This form is **not the production camera/capture/upload UI**.

The existing JobWorker and full pipeline handler run on all three items;
only segmentation (deterministic full-frame mask) and attribute extraction
(existing FakeExtractor with explicitly assigned fictional fields) are
substituted. Matte, rectify, classical prettify, cutout, persistence and
worker transitions run for real. The runner verifies separate browser
create/upload/queued/done requests for the new item and checks one extractor
call with exactly the generated bytes, source/cutout/prettified assets bound
to the owning item and their SHA-256 digests, and processed PNGs fetched from
signed URLs via TestClient. The fake provider provenance and unmeasured
cost (null) are required; model quality/latency/cost are **not** measured.
No placeholder job or asset rows are inserted. Python outbound socket
connect/DNS audit events are rejected in the disposable backend. Review
retains its honest swatch placeholders rather than displaying processed images.

The browser then makes the actual PATCH and export POST using unchanged
application code. It edits the second draft's condition from good to poor,
verifies the actual repository's second row changed while the first remains
untouched, exports exactly that second server item, and checks the mapper's
single data row, exact response metadata, condition ID 7000, and that the
exported signed picture URL references that item’s generated prettified
asset. The browser does not fetch that URL; no real marketplace import or
upload is attempted.
An injected denying clipboard records the returned synthetic CSV bytes
only in browser memory, deliberately rejects the actual OS operation, and
verifies the real UI renders **CSV from the server**, a copy failure and
no copied/shared success. The actual export_clicked event is accepted (202);
no export_delivered event is sent. The fixture verification endpoint and all
request logs are temporary synthetic evidence only.

Observed at 390×844 in fresh Chromium: `connected_fixture_slice:
PASS`, actual browser create 202, signed PUT 201, queued/done, AssetPack 200,
PATCH 200,
export 200, accepted click event 202, exact new item and foreign item 404.
Generated intake passed for all three items.
No browser Worker/camera/live-camera chunk or processed asset request,
rejected fixture route, outbound application/proxy request, browser page
error, clipboard write, OS share or file download. The strict browser network
gate and non-forwarding-except-the-single-loopback-origin proxy remain in
force. The local mock counter is not initialized by the configured fixture
path. This proof complements, but does not replace, the fully unconfigured
desktop/phone mock UI acceptance above. It does not verify production
camera/library capture or upload UI, processed image rendering, real capture,
model inference/accuracy, provider-backed identity, actual share or
clipboard delivery, cross-account/session isolation, production storage,
native UI or marketplace compatibility.

Independent supporting checks passed: 27 existing real-mapper API export
tests on the locked Python fixtures, 239 mobile tests, TypeScript and
repository-wide Ruff. No new dependency, production configuration, source
workflow, actual provider or deployment change is part of this test harness.

# HANDOFF — mobile (E6)

Owner: MOBILE ENGINEER (Expo / React Native / TypeScript), `apps/mobile/`.
Scope rule: stay in `apps/mobile/`. Reads `packages/shared` vocabulary and the API contract; does not touch backend code.

## E6-T1 — App shell, routing, Supabase anon auth, analytics emitter

**What works**
- App shell, gated behind anonymous sign-in (`AuthProvider`): `anon_<uuid>` on first launch when
  Supabase env is unset (mock mode), so the app is fully runnable with no backend.
- `API_BASE` comes from `expo-constants` (`app.json` `extra`); never hardcoded. When unset, every
  screen renders mock data.
- Analytics emitter (`src/lib/analytics.ts`) with the frozen vocabulary, including
  `subscription_started`. Dev loud-fail on malformed events; no-op/console in mock mode.

**Session persistence (E6-T1 follow-up — anonymous identity survives a relaunch)**

- **Bug fixed.** supabase-js defaults `persistSession: true` but persists through
  `localStorage`, which RN does not have; it then falls back to an in-memory adapter, so every
  native launch minted a new `anon_<uuid>` — new items, new quota, new analytics subject.
  `createClient` now receives `auth.storage: supabaseSessionStorage` (AsyncStorage), so the
  persisted session is restored. Launch reads it with `getSession()` (no network round trip, so
  it works offline); `signInAnonymously()` runs only when there is genuinely no stored session.
- **Mock mode persists too.** `src/auth/sessionStorage.ts` stores the fallback identity in one
  versioned JSON document under `snaplist.anon-subject.v1` in the same AsyncStorage. On launch
  it is read back; a fresh uuid is generated only when nothing valid is stored, and is written
  before it is returned. Resolution is single-flight per process (StrictMode double-mount).
- **Offline relaunch.** When Supabase cannot answer (offline, or no session and sign-in
  fails), the durable local identity is used rather than minting a new one. When Supabase does
  answer, the local copy is refreshed with that id and `is_anonymous`, so an offline next
  launch still shows the same id and the right `anon_`/`usr_` prefix.
- **ADR-003 preserved.** Anonymous first, no email required anywhere. Identification keeps the
  user id and only flips the prefix (`subjectFor`), and the identified state is now persisted so
  a relaunch stays `usr_<same id>`. Mock `signInWith*` read the id from `userIdRef` rather than
  the render's state, so a callback captured by a memoized child cannot extend a stale identity.
  Sign-out deliberately starts a new anonymous id and persists it.
- **Web.** AsyncStorage's web shim is `localStorage` under the same `sb-…-auth-token` key
  supabase-js used before, so existing web sessions are read back, not orphaned. No change to
  the session key.
- **Draft keying — deliberate, unchanged.** `snaplist.drafts.v1` stays one document, not keyed
  by subject. Before this ticket the subject changed every launch, so a per-subject key would
  have orphaned the queue each time; now it is stable. The only same-device subject change left
  is explicit sign-out, and keeping the seller's unexported photos is the E6-T5 DoD. Re-keying
  would need a migration and a contract change for a case outside v1's threat model. Rationale
  is recorded at the top of `src/offline/storage.ts`. No existing drafts are orphaned.
- **Tests.** `test/session-storage.test.mjs` (22 cases) runs the real compiled module against a
  storage double: stored-not-regenerated, exactly-one-on-first-launch, corrupt/absent degrades
  to a fresh id, read/write failures never reject, identification keeps the id, the read-only
  `peekLocalSubject` probe (never generates, never writes, null on corrupt), plus the real
  `@supabase/supabase-js` restoring a session *with* the adapter and losing it *without*.
  `test/static-guards.test.mjs` pins the static AsyncStorage import and the `storage:` option.
- **Second launch-path bug, found in review (2026-12-01).** The first cut called
  `signInAnonymously()` whenever `getSession()` returned null — but that is also what an
  *expired or revoked* session looks like on a live relaunch, not just a first launch. It would
  mint a new anonymous user and `persist` would overwrite the stored id: the same "new identity,
  new items, new quota" failure the ticket exists to remove, on a different trigger. The launch
  path now asks `peekLocalSubject` (a read-only probe) whether this install already has an
  identity, and continues as that seller instead of minting one. `signInAnonymously()` runs only
  when the probe finds nothing — a genuine first launch. Pinned by the four `peek_*` tests,
  proven red by mutating the probe to return a fabricated id (4 failures), then restored.
- **Unverified.** Device-level force-quit (no emulator here) — the persistence *logic* is
  proven, not the OS flush. `npx expo export` could not run in this worktree because its
  `@babel/runtime` symlink points at a path outside the worktree (pre-existing environment
  issue, unrelated to this change); run it from the main checkout before release.

## E6-T2 — Capture (single item) — updated 2026-12-01

`expo-camera@15.0.16` is installed (SDK 51). The screen now takes a **real** photo when the device
has a camera and permission, and says plainly when it does not.

- **Real capture**: `CameraView` (`facing="back"`) behind the same quad-guide overlay and
  "Shoot the back" prompt. The shutter calls `takePictureAsync({ quality: 0.85, imageType: "jpg" })`
  once the preview has fired `onCameraReady`. Torch is the real `enableTorch` prop while the camera
  is live; on the demo path it stays a labelled state toggle.
- **Honest fallback** (`src/lib/captureFallback.ts`, pure + tested): permission denied / blocked,
  no camera, or a preview that fails to mount all fall back to the existing mock path and the
  screen prints the reason in plain words. There is no code path that reports a capture that did
  not happen: while the permission answer is unknown the shutter reads "Checking camera…" and is
  disabled, and a mock item is labelled "(demo)" in the list.
- **Native must not use `isAvailableAsync`**: `expo-camera@15`'s iOS/Android modules do not
  implement it (`CameraViewModule.swift` / `.kt` expose no such function), so it rejects on every
  real phone. `resolveCameraAvailability` therefore treats the probe as authoritative on **web
  only**; on native availability is "the module loaded and the view mounted", with `onMountError`
  as the failure signal. `test/capture-photo.test.mjs` pins the missing native function, so an
  upgrade that adds it fails the test and forces this decision to be revisited.
- **The 8x8 fixture is gone** (`src/lib/fixture.ts` / `fixturePhoto.ts` deleted). Live mode now
  uploads the bytes it captured: `src/lib/capturePhoto.ts` persists the frame to
  `documentDirectory/captures/<item_id>.<ext>` (not the evictable cache — a real photo cannot be
  regenerated), reads it back, and computes `byte_size` / `source_sha256` with a hand-written
  SHA-256 (`src/lib/photoBytes.ts`; Hermes has no guaranteed `crypto.subtle`). Those values and the
  URI are persisted **on the draft**, so a resume after a force-quit replays the create and the PUT
  for the same bytes. A draft with no photo metadata fails honestly instead of sending the fixture.
- **Ordering (E6-T5 invariant)**: the photo is persisted and described *before* the draft is
  committed, and the draft is committed *before* any network call. A copy that fails enqueues
  nothing.
- **Batch (E6-T6)** is unchanged in shape: each tap enqueues its own item with its own progress and
  its own photo; per-item failure never aborts the others. A `busyRef` guard stops a double tap
  from handing two drafts the same `batch_index`.
- **Analytics** unchanged: `upload_started` carries `capture_mode` ("single"/"batch") and, in
  batch, `batch_index` — emitted by the provider (at create time in live mode, at capture time in
  mock mode).
- **Config plugin**: `app.json` now lists `["expo-camera", { cameraPermission: <the existing
  NSCameraUsageDescription string>, microphonePermission: false, recordAudioAndroid: false }]`.
  `recordAudioAndroid` defaults to **true**; a still-photo app must not request
  `android.permission.RECORD_AUDIO`. `NSPhotoLibraryUsageDescription` is untouched.

### E6-T2 verification (2026-12-01)

Run from `apps/mobile` in the `feat/e6t2-real-camera` worktree.

```
$ node --test test/*.test.mjs
ℹ tests 103
ℹ suites 0
ℹ pass 103
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

```
$ npx tsc --noEmit
(clean — exit 0, no output)
```

```
$ npx expo config --type public      # the plugin is applied
  android: {
    package: 'com.snaplist.app',
    permissions: [ 'android.permission.CAMERA' ]      # no RECORD_AUDIO
  },
  ios: { infoPlist: { NSCameraUsageDescription: 'SnapList uses the camera to photograph the garment you are selling.',
                      NSPhotoLibraryUsageDescription: '…' } }
```

```
$ npx expo export --platform web --output-dir /tmp/sn-e6t2-web --clear
Web Bundled 2155ms index.ts (274 modules)
_expo/static/js/web/index-4abe0768b85c587d8f224b2b1c23770c.js (,) 697 kB
index.html (,) 1.18 kB
metadata.json (,) 49 B
App exported to: /tmp/sn-e6t2-web
```

The bundle is **697 kB** (baseline before this ticket: 663 kB — the ~34 kB delta is expo-camera's
web module; both verified to contain "Live camera"/"Demo camera" copy, the new one also contains
`takePictureAsync`/`isAvailableAsync`). Module count drifts with cache, as before; the byte figure
is the stable one.

**Worktree caveat, stated plainly.** `expo export` does not run in this worktree with the
committed `metro.config.js`: the worktree has no root `node_modules`, and `apps/mobile/node_modules`
is a symlink into the *main* checkout, which lies outside the worktree's watch folders, so Metro
cannot crawl it (`Unable to resolve module @babel/runtime/helpers/interopRequireDefault`). The
export above was produced by temporarily pointing `watchFolders` at the main checkout for the
duration of the command and restoring `metro.config.js` immediately after (`git status` shows it
unmodified). The same command run in the main checkout against the same source succeeds with the
committed config. Nothing in `metro.config.js` was committed.

### What I could NOT verify (E6-T2)

- **No device and no simulator was used.** Real `takePictureAsync`, real `enableTorch`, the
  permission prompt, `onCameraReady`, and `onMountError` are exercised only by types and by the
  pure decision tests — not by a phone. The web fallback path (no camera in a headless browser)
  is also not proof of phone behaviour.
- **The 50 MB API body cap vs a real phone JPEG** is a reasoned argument (a 0.85-quality phone
  JPEG is far below it), not a measurement.
- **The native `isAvailableAsync` absence** is read from the installed Swift/Kotlin sources, not
  observed at runtime on a device.
- **A real worker accepting the captured photo** (`no_garment` clearing) needs the live API and a
  real garment photo; not run here.
- **iOS prebuild** was not run (no `expo prebuild` in this environment); the permission wiring is
  verified through `expo config --type public` only, which shows the plugin's rendered
  `android.permission.CAMERA` and the iOS usage strings. That is config, not a built app.
- **Persistence across a real force-quit** on native is still the E6-T5 storage contract plus the
  new `documentDirectory/captures/` copy; no force-quit was performed on a device.

## E6-T3 — Review + attribute editing

- Side-by-side original vs prettified (mock colour blocks), Approve / Retry / Remove-bg-waitlist,
  horizontal swipe between items.
- Editable attribute chips for category / colour / pattern / material with a subtle confidence
  bar; one-tap correct.
- Optimistic PATCH + rollback: a "Simulate offline (next edit fails)" switch makes the next PATCH
  fail, the UI reverts to the previous attributes, and the §6 `internal` copy is shown (never a
  `reason_code`).
- Emits `prettify_approved` (with `job_latency_ms`, `prettify_latency_ms`, `attrs_latency_ms`) and
  `attributes_edited` (with `fields_touched` — reading counts as touching — `edited_field_count`,
  and `field_names` **without values**).

## E6-T4 — On-model + Export

- **On-model**: Pro paywall (`paywall_impression` emitted once by `<PaywallCard>`), then a
  **one-time consent gate that quotes `docs/templates/consent-copy.md` v1.0 verbatim** (the vton
  request cannot be made until acknowledged), a model-card picker, and a slot showing
  not_requested / rendering / ready. It is its own route, so it **never blocks review** (ADR-004).
- **Export**: marketplace picker (eBay / Poshmark / Vinted / copy), CSV row preview, and a real
  share/copy action (`Share.share` on native, guarded clipboard on web — see the honesty batch
  below). Emits `export_clicked` (`export_latency_ms`) on the attempt and `export_delivered`
  (`bytes`, `delivery_latency_ms`) only after the seller actually receives the file. Free tier
  is capped at 3 exports in mock mode, then `export_limit` paywall.
  `export_latency_ms` is already a real client measurement on both paths: `Export.tsx` starts a
  clock on tap and stops it after `buildCsvPreview`, before the event is emitted (the preview is
  built from the draft already in memory; no fetch is involved). It was left unchanged.
- `subscription_started` carries `amount_cents: 4900` (Pro $49/mo, per BRIEF §Payments).
- **Live wiring (2026-12-01).** Both are now real when `API_BASE` is set; mock mode is unchanged.
  - **Paywall variant** is read from `GET /v1/paywall/variant` (E8-T4) with the normal auth
    header, and `paywall_impression` carries the server's `{variant}`. A failed or malformed read
    renders the card and **skips the impression** for that show — it never substitutes the mock
    hash, because a wrong variant corrupts the A/B comparison (ADR-005 §2). Mock mode keeps the
    deterministic subject hash.
  - **Export** calls `POST /v1/exports` with `{marketplace, item_ids:[server_item_id]}` and shows
    the returned `csv`; `requires_manual_columns` / refused rows / warnings are surfaced. The
    preview before the tap is still the offline estimator (`../lib/csv`); it is replaced by the
    server's file on success. `export_clicked` fires before the request; `export_delivered` fires
    **only** when a non-empty CSV came back — a 402 / 422 / transport failure / empty 200 emits
    `export_clicked` alone (CONTRACTS §7 "attempt is not success"). A 402 opens the export-limit
    wall. The pure rules live in `src/lib/exportFlow.ts` and are covered by
    `test/export-paywall-live.test.mjs`.
  - **Not verified end-to-end:** the server was not started; request/response shapes are pinned
    against `apps/api/routers/{exports,usage}.py` and `responses.py` by unit tests with a fake
    `fetch`, not by a live round trip.

**Bug found while wiring the live path (2026-12-01): events carried the wrong `item_id`.**
`POST /v1/events` binds `item_id` to the caller — it looks the uuid up with
`repository.get_item(..., user_id=caller.user_id)` and answers **404** for anything it cannot
resolve (`apps/api/routers/events.py`, rule 3). Every screen was emitting the **local**
`DraftItem.item_id`, a client-side screen key the server has never seen. In live mode that is a
404 on `upload_started` / `prettify_approved` / `attributes_edited` / `export_clicked` /
`export_delivered`, and `analytics.ts` drops a failed send with only a console warning, so the
whole funnel was lost silently — and the per-item reports (`activation_items_exported_7d`,
`tool_time_ms`) join on the id, so a mixed stream would split one item in two.

Fix: one helper, `eventItemId(item)` in `src/lib/liveFlow.ts`, returns `server_item_id` when it is
a non-empty string and the local id otherwise (mock mode, or a capture that failed before create).
`Review.tsx`, `Export.tsx` and `DraftsProvider.tsx`'s `upload_started` all use it. Pinned by
`test/event-item-id.test.mjs`; proven red by mutating the helper to return the local id (1 test
fails), then restored. 89 mobile tests pass, `tsc` clean.

### Live client latencies (E6-T4, 2026-12-02)

**The defect fixed:** with `API_BASE` set, `pollJob` wrote only the server-side
`job_latency_ms`; `prettify_latency_ms` and `attrs_latency_ms` stayed at `createDraftItem`'s
default `0`, so `prettify_approved` understated tool time. The live pipeline now measures them.

**Exact definitions (documented in `src/lib/liveFlow.ts`):** the API exposes one `kind: "full"`
job (segment + prettify + attributes) and one `AssetPack`; there is no per-stage timestamp. The
two fields are deliberately **different** numbers:

- `prettify_latency_ms` = shutter tap (`DraftItem.shutter_at`, written before `takePictureAsync`
  and persisted) → the client clock when the `done` poll plus `GET /v1/items/{id}` is in hand,
  i.e. when the image is available to the review screen. This is the whole machine wait.
- `attrs_latency_ms` = **approve tap → attributes screen interactive**, per `docs/METRICS.md`.
  In this app the attributes are already on screen before the tap, so the honest interval is the
  one-frame state update the tap triggers, measured in `Review.tsx` via `attrsLatencyMs`. It is
  NEVER copied from the pipeline wait.

**Correction made during review.** The first cut reported the full shutter→result interval on
BOTH fields, reasoning that "tool time counts it once". That is wrong: `docs/PLAN.md` computes
`tool_time_ms = prettify + attrs + export`, so double-reporting the wait inflates tool time and
pushes `attrs_p90` past its 8 s gate — a number that gets worse because the data got worse.
Corrected before landing; `test/live-reconcile.test.mjs` now pins that `liveLatencies()` does not
return an `attrs_latency_ms`, and a mutation that reintroduces the double-report fails.

Both ends are client clocks, so device/server skew cannot affect them; `job_latency_ms` remains
the separate server-side number. NOT included: the seller's time on the review screen before
deciding (`fields_touched` owns that), and the review screen's paint (a synchronous render from
the stored draft, so the value understates by at most one frame). Values are clamped to `>= 0`,
and `withLiveLatencies` never lowers an already-stored value on resume. A draft with no
`shutter_at` (persisted before this fix) keeps its old values instead of reporting a fake 0.
The mock path is untouched: it still uses `mockLatencies()` and carries no shutter timestamp.

**Verified:** `node --test test/*.test.mjs` (113 pass) and `npx tsc --noEmit` (clean). Mutations
that (a) made the computed interval `0` and (b) copied the discovery wait into `attrs` both
failed tests; restored each time. Not verified: no live server here, so values from a real round
trip are unproven — the pure timing logic is proven, not an actual network measurement.
`expo export` cannot run in a worktree; it remains a manual release gate.

### Honesty + recovery batch (2026-12-02)

Seven confirmed defects fixed; mock mode's behaviour is unchanged except where a fix explicitly
targets it (none do — every live-only branch is gated on `hasApi`).

1. **Export no longer claims a file the seller cannot take.** The live path rendered the server
   CSV and set `copied` with no clipboard/file write. Delivery is now an injectable
   `CsvDelivery` (`lib/delivery.ts`): native uses React Native's built-in
   `Share.share({message, title})` (no new dependency), web uses guarded
   `navigator.clipboard.writeText` with the CSV still on screen. `export_delivered` fires only
   after the share resolves `sharedAction` or the clipboard write succeeds; a dismissed share or
   refused clipboard emits `export_clicked` alone and says nothing was saved (`export_clicked`
   is still the attempt, CONTRACTS §7). The button reads "Shared / copied" only then; the CSV
   heading is "CSV from the server" when it was not handed over. Mock mode still simulates.
2. **Analytics no longer drops non-2xx silently.** `analytics.ts` inspects `response.ok` and
   `console.warn`s the status plus a ≤200-char body snippet for a 401/404/422/429. It still
   never throws. Pinned by a fake fetch returning 401 and 422.
3. **Live Upgrade / on-model are honest.** `upgradeToPro` returns early in live mode (no
   checkout exists) and the paywall's Upgrade button is disabled with "Subscriptions aren't live
   yet"; the impression still fires. `requestOnModel` in live mode calls the real
   `POST /v1/items/{id}/on-model` (`apiCore.requestOnModel`); 501/402 map to a seller-facing
   "On-model rendering is not available yet. Nothing was charged." (no `reason_code`) and the
   slot returns to `not_requested`. `visibleOnModelState` refuses to paint `ready` for a
   `mock://` URL in live mode even on a draft persisted by the old simulation.
4. **A `done` job's AssetPack GET is no longer terminal.** `fetchAssetPackWithRetry` tries three
   times with backoff; if it still fails the draft stays `running` + `last_error`
   (`withItemFetchPending`) with its server ids and `upload_state: "uploaded"`, so the existing
   mount/reconnect resume re-polls the already-`done` job. `retryDraft` cannot mint a new item
   for a non-`failed` draft, so no second quota unit. A genuine `job.state === "failed"` still
   retries as a new item + key.
5. **Reconnect skips terminal failures.** `setOnline(true)` uses
   `shouldResumeOnReconnect` → `nextLiveStep`, which is `"none"` for `failed`; mock mode keeps
   retrying its simulated failures.
6. **Plan/limit/used are propagated, not hardcoded.** `lib/quota.ts` parses the 402's
   `{plan, limit, used}` and `GET /v1/usage` into one `QuotaInfo`; the provider stores it from
   usage and from a create 402, and the export screen from an export 402. Paywall copy renders
   those numbers ("Starter plan · 100 of 100 items used this month") and, with no server
   details, prints no digits at all. The literal "3 free items" / "400 items/$49" lines are
   gone from the copy. No string is built from a `reason_code`.
7. **Draft-load race closed.** The load effect commits
   `mergeLoadedDrafts(itemsRef.current, loaded)` (in-memory wins by `item_id`, persisted rows
   follow), so a capture committed while `loadDraftItems()` is in flight is not overwritten.

New tests: `test/quota-copy.test.mjs` and `test/on-model-live.test.mjs`; the export,
analytics-auth and live-reconcile suites gained delivery, non-2xx, resumable-fetch, reconnect
and merge cases. Full suite: **187 pass**, `tsc --noEmit` clean.

Mutation proofs (restored afterwards): (a) removing the delivery-status guard made both
cancelled/failed delivery tests red (`export_delivered` emitted anyway); (b) making
`withItemFetchPending` return `status: "failed"` made the "exhausted GET stays resumable" test
red (Retry then minted a new item).

**Not verified:** no device/simulator, so `Share.share`/`navigator.clipboard` behaviour on a
real OS is unproven (the decision logic is pinned through the injectable interface); no live
API was started, so the 402/501/usage round trips are tested against mirrored shapes, not a
running server. `expo export` cannot run in a worktree (pre-existing environment issue).

## E6-T5 — Local drafts + offline queue

- `DraftsProvider` is the single source of truth for items; every change is persisted.
- Persistence is real and durable: `./storage.ts` statically imports `expo-file-system` (17.0.1) and
  writes the whole queue to a versioned JSON document in `documentDirectory` on every change;
  `localStorage` is the web fallback. On mount, any `queued`/`running` item is resumed, so a
  force-quit mid-job recovers. Deliberately one JSON document, not SQLite: the queue is one ordered
  array rewritten whole on each mutation, so a schema + a second native module buy nothing.
- The free-tier wall interacts with **drafts, not the camera**: the 4th capture is saved as
  `blocked_by_quota` and is never discarded.
- `Drafts` screen lists every persisted item, in-flight / quota-blocked counts, §6 failure copy,
  Retry, Remove, and Review.
- **Staged-photo lifecycle (2026-12-02).** E6-T2 stages each real capture to
  `documentDirectory/captures/<itemId>.<ext>` — deliberately the durable directory, so a
  force-quit keeps the photo. The consequence was a leak: `removeItem` only dropped the draft
  row and left the multi-megabyte JPEG behind, so every Remove leaked a photo permanently.
  `removeCapturedPhoto` (in `lib/capturePhoto.ts`) now deletes it when the draft is removed. It
  is guarded to delete **only** a `file://` URI that is a direct child of `captures/` (no
  traversal, no sibling dirs, no `data:` URIs), and it never throws — a discard the seller
  confirmed must not fail on cleanup. Pinned by six `remove_*` cases in
  `test/capture-photo.test.mjs`; the path guard is proven red by removing it, then restored.
  Known residual: a capture that fails before upload and is Retried as a *new* item
  (`retryDraft` clears server ids) leaves the old staged file, because the old draft row is
  reused rather than removed. That is a smaller leak than the Remove path (it needs a retry
  after a pre-upload failure) and is recorded here rather than silently fixed.

## E6-T6 — Batch capture

- Single/Batch mode toggle; every tap enqueues its own upload with per-item progress.
- A per-item failure is a first-class row (which item, §6 copy, Retry) and never aborts the others;
  partial success is the normal state.
- `upload_started` carries `capture_mode: "batch"` and `batch_index`.
- **DoD gap fixed (2026-12-02).** The failed-row branch rendered the §6 copy and Retry but
  **not** the `#N` batch label the other three branches show — so five failed shots in a batch
  were five identical boxes, and the seller could not tell which one Retry retried. That is
  exactly the "which item" the ticket's DoD names. The label is now rendered above the copy;
  pinned by `static-guards.test.mjs::aFailedBatchRowNamesWhichItemFailed`, proven red by
  removing the label, then restored.
- **Still not device-verified:** the E6-T6 acceptance is "shoot 5, kill the app mid-batch,
  relaunch, paste the queue state". The queue/partial-success logic is exercised by the draft
  provider's tests and the storage contract, but a real kill-and-relaunch on a device is not
  possible here (same limitation as E6-T1's force-quit).

## Verification output (real)

```
$ cd apps/mobile && npx tsc --noEmit
(clean — exit 0, no output)
```

```
$ npx expo export --platform ios --output-dir /tmp/sn-doc-ios --clear
warning: Bundler cache is empty, rebuilding (this may take a minute)
iOS Bundled 27723ms index.ts (628 modules)

Exporting , bundle, for ,: 1  ios
_expo/static/js/ios/index-06de54fa6af3b4be1f492d8c7c2f3b5f.hbc (,) 2.17 MB

Exporting , file,: 1
metadata.json (,) 142 B

App exported to: /tmp/sn-doc-ios
```

```
$ npx expo export --platform web --output-dir /tmp/sn-doc-web --clear
warning: Bundler cache is empty, rebuilding (this may take a minute)
Web Bundled 19411ms index.ts (254 modules)

Exporting , bundle, for ,: 1  web
_expo/static/js/web/index-d6681152cdbca8b2a65d19b422608824.js (,) 647 kB

Exporting , file,: 2 s
index.html (,) 1.18 kB
metadata.json (,) 49 B

App exported to: /tmp/sn-doc-web
```

Both are measured with `--clear`, i.e. from a cold cache — and **the module count is not a
fixed number**: it drifts with cache state and with the tree (warm-cache web runs have been seen
across 241–254 modules for the same 647 kB bundle). Quote the byte figure, which is stable; treat
the count as indicative. Before the `metro.config.js` resolver fix the iOS command failed with
`Unable to resolve module @supabase/functions-js` — that message is the reproducible part; the
count it reached before failing drifts too (560–564). The older 573-module / 1.57 MB figures
predate both the static supabase import and expo-file-system.

**The Hermes `.hbc` is not byte-reproducible, and build identity must not pretend it is.**
Exporting an identical source tree twice has produced the same file name, the same
`index-<hash>` stamp and the same size while the **file md5 differed**. Mobile build identity
here therefore pins the **filename hash** (`index-<hash>` — what `metadata.json` and the
native build reference) and never the bytes. The hash is **commit-scoped**: it changes whenever
the source changes (this run: `06de54fa…` at `e2d12a6`), so quote it with the commit; the durable
artifact is the byte size. Do not diff `.hbc` md5s between builds and call the difference a
regression, and do not use them as a cache key.

`apps/mobile/dist/` is gitignored (`.gitignore:14`).

## What is stubbed / deferred (honest)

- **`expo-camera` is installed** (15.0.16) and the capture screen takes a real photo when the
  device has a camera and permission (E6-T2, updated 2026-12-01). The mock path remains for mock
  mode, denied/blocked permission, no camera, and a preview that fails to mount — and the UI says
  which one is live. **No device or simulator has been run**, so the camera behaviour itself is
  still unverified on hardware (see the E6-T2 section).
- **`expo-file-system` is installed** (17.0.1): the draft queue really does survive a force-quit.
  `expo-sqlite` is intentionally NOT added — see E6-T5 above. `localStorage` covers web.
- **Supabase is installed and imported statically** (`@supabase/supabase-js` ^2.119.0 +
  `expo-constants` 16.0.0): the client is constructed only when `hasSupabase` is true, so mock mode is
  unchanged when env is absent. `@snaplist/shared` is still NOT imported — the analytics vocabulary
  is a local typed mirror of `packages/shared/src/analytics.ts` (must not drift), because CI runs
  `lint_ts` before `test_js` builds `packages/shared/dist` and `dist/` is gitignored.
- **`paywall_variant` is now read from the server** in live mode (`GET /v1/paywall/variant`); the
  deterministic subject hash is mock-mode only (see E6-T4 "Live wiring").
- **On-model renders are still blocked**, but are no longer faked in live mode: `requestOnModel`
  calls the real `POST /v1/items/{id}/on-model`, which answers 402 (plan) / 501 (not
  implemented) today, and the screen surfaces that honestly. Mock mode still simulates. Real
  renders are BLOCKED on `FASHN_API_KEY` / `MODAL_TOKEN` — see `packages/vision/BLOCKED.md`.
- **Subscriptions are not live.** Live mode shows a disabled "Subscriptions aren't live yet"
  Upgrade button and never grants Pro locally; the mock-mode funnel is unchanged.

## 10-line summary

1. E6 is built end-to-end in mock mode: Capture → Review/Attributes → On-model → Export, plus Drafts.
2. `tsc --noEmit` is clean; no `any` in the app.
3. `expo export` succeeds for iOS (628 modules, 2.17 MB, pre-E6-T2) and web (697 kB after E6-T2;
   module count drifts with cache). The E6-T2 web export needed a temporary worktree-only Metro
   `watchFolders` tweak — see that section; `metro.config.js` is uncommitted/unchanged.
4. Every screen renders with mock data when `API_BASE` is unset.
5. All frozen analytics events are emitted from the screen that owns them.
6. On-model quotes the E9 consent block verbatim and gates the render on acknowledgement.
7. Offline queue persists and resumes; the 4th capture is saved, not lost.
8. Batch is per-item with partial success and per-row retry.
9. E6-T2 (2026-12-01): real `expo-camera` capture with an honest mock fallback; live mode uploads
   the captured bytes and their real digest, not the retired 8x8 fixture. E6-T4: export and the
   paywall variant are live-wired (unit-tested against the real server shapes; not run against a
   started server). Live client latencies are measured. Still deferred: SQLite (not needed).
10. Next: run `npx expo start` on a real device (the one thing E6-T2 could not verify).

## Correction — 2026-12-02: test counts in the dated blocks above

> The verification counts above are snapshots from the dates they name; the suite has grown with
> later merges. On current `origin/master` (`cf89803`), `cd apps/mobile && node --test
> test/*.test.mjs` reports **154 tests / 154 pass / 0 fail**, and `npx tsc --noEmit` exits 0. The
> older figures in this document are the 89-test count in the `item_id` fix, the 103-test E6-T2
> block, and the 113-test E6-T4 block; none of those behavioural claims is retracted. The current
> suite spans 11 `test/*.test.mjs` files.

### Draft-load validation (2026-12-02)

The queue loader accepted any JSON array (`Array.isArray` only), so a syntactically valid but
malformed document — `[{}]` — loaded and `Drafts.tsx` crashed at `item.item_id.slice` on
launch. Validation now happens at that boundary, not in each screen:

- a row with no usable `item_id` is **dropped** (it is the key every screen and the resume loop
  use; it cannot be rendered or recovered);
- an identifiable row is **repaired**, not dropped — unknown `status` → `queued` (resume
  re-derives the next step from ids + `upload_state`), bad `capture_mode` → `single`, negative
  or non-numeric latencies → `0`, non-array `on_model_urls` → `[]`, non-boolean
  `blocked_by_quota` → `false`. Repair is chosen because the draft row is the only pointer to a
  staged photo; dropping it would orphan the file.
- both backends (file system and `localStorage`) go through the same sanitizer.

Tests: four new cases in `test/storage-contract.test.mjs` (malformed rows never reach the
screen; an unkeyed row is dropped and the rest kept; a damaged-but-identifiable row is repaired;
`localStorage` rows are validated too). Full suite **199 pass**, `tsc` clean. The repair test is
proven red by removing the repair (1 failure), then restored.

### Header shows the account's plan (2026-12-02)

The shell rendered `isPro ? "Pro" : "Free"`, so a **Starter** subscriber read "Free" in the
header — the boolean could not express three plans. The header now renders the plan from
`GET /v1/usage` (`quota.plan`, exposed by `planName()`), falling back to the boolean only until
the server answers. Mock mode has no server, so it keeps the boolean.

### Current suite (2026-12-06)

`cd apps/mobile && node --test test/*.test.mjs` → **200 tests, 200 pass, 0 fail**;
`npx tsc --noEmit` exits 0; `pnpm -w test` (mobile + shared) exits 0. The counts quoted earlier
in this document are dated snapshots, not retractions of their behavioural claims.

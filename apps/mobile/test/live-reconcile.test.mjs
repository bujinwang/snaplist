/**
 * Live-flow reconciliation and retry semantics (`src/lib/liveFlow.ts`) — E6-T3.
 *
 * The rules pinned here are the ones that decide whether a seller's photo is lost or a quota
 * unit is spent twice:
 *
 *   1. the LOCAL `item_id` is the stable screen key and is never replaced by a server id;
 *   2. server ids only ever come from the create response — nothing invents one;
 *   3. the stored `idempotency_key` is reused on every retry, so a lost create response
 *      recovers the original item;
 *   4. `upload_state` is what resume keys off (`uploaded` -> poll, `pending`/`failed` ->
 *      replay the create for a fresh signed URL);
 *   5. a 402 keeps the photo as `blocked_by_quota`, never as a failure.
 *
 * Pure functions only; the module has no Expo imports, so the test compiles it with the repo's
 * `typescript` (the same approach as `storage-contract.test.mjs`) and requires it directly.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url);

const scratch = mkdtempSync(join(tmpdir(), "snaplist-live-reconcile-"));

execFileSync(
  process.execPath,
  [
    nodeRequire.resolve("typescript/bin/tsc"),
    join("src", "lib", "liveFlow.ts"),
    "--outDir",
    scratch,
    "--rootDir",
    "src",
    "--module",
    "commonjs",
    "--target",
    "es2020",
    "--skipLibCheck",
    "--esModuleInterop",
    "--moduleResolution",
    "node",
  ],
  { cwd: mobileRoot, stdio: "pipe" },
);

const flow = nodeRequire(join(scratch, "lib", "liveFlow.js"));

const {
  MAX_COLORS,
  capColors,
  coerceReasonCode,
  createInputFor,
  idempotencyKeyFor,
  jobLatencyMs,
  nextLiveStep,
  reconcileCreate,
  retryDraft,
  withCreateFailure,
  withJobDone,
  withJobFailed,
  withJobRunning,
  withQuotaBlock,
  withUploadFailure,
  withUploadSuccess,
} = flow;

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function draft(overrides = {}) {
  return {
    item_id: "local-1",
    idempotency_key: "upload-12345",
    capture_mode: "single",
    originalColor: "#cdc6bd",
    prettifiedColor: "#f7f5f1",
    status: "queued",
    job_latency_ms: 0,
    prettify_latency_ms: 0,
    attrs_latency_ms: 0,
    on_model_state: "not_requested",
    on_model_urls: [],
    vton_status: "queued",
    created_at: "2026-01-01T00:00:00Z",
    retry_count: 0,
    ...overrides,
  };
}

const CREATE = {
  item_id: "11111111-1111-4111-8111-111111111111",
  job_id: "22222222-2222-4222-8222-222222222222",
  upload_url: "https://api.example.com/v1/uploads/source.jpg?exp=1&sig=aa",
};

const ATTRS = {
  category: "top",
  colors: ["black"],
  pattern: "solid",
  material: ["cotton"],
  fit: "regular",
  condition: "good",
  defects: [],
  keywords: [],
  confidence: {},
  needs_review: [],
  model_version: "vlm:1",
};

// ---------------------------------------------------------------------------------------------
// Idempotency
// ---------------------------------------------------------------------------------------------

test("a valid stored idempotency key is reused verbatim on every retry", () => {
  const stored = "upload-abcdef";
  assert.equal(idempotencyKeyFor(draft({ idempotency_key: stored })), stored);
  // Re-retrying the reconciled draft must still pick the same key.
  const retried = reconcileCreate(draft({ idempotency_key: stored }), CREATE);
  assert.equal(idempotencyKeyFor(retried), stored);
});

test("a missing or out-of-range key is regenerated inside the API bound", () => {
  for (const bad of ["", "short", "x".repeat(201), undefined]) {
    const key = idempotencyKeyFor(draft({ idempotency_key: bad }));
    assert.equal(typeof key, "string");
    assert.ok(key.length >= 8 && key.length <= 200, `key length ${key.length} is outside 8-200`);
    assert.notEqual(key, bad);
  }
});

// ---------------------------------------------------------------------------------------------
// Create reconciliation
// ---------------------------------------------------------------------------------------------

test("the local item_id survives reconciliation; server ids come from the response", () => {
  const before = draft();
  assert.equal(before.server_item_id, undefined, "no server id exists before the create");
  assert.equal(before.server_job_id, undefined);

  const afterCreate = reconcileCreate(before, CREATE);

  assert.equal(afterCreate.item_id, "local-1", "the screen key must not change");
  assert.equal(afterCreate.server_item_id, CREATE.item_id);
  assert.equal(afterCreate.server_job_id, CREATE.job_id);
  assert.equal(afterCreate.upload_state, "pending");
  assert.equal(afterCreate.status, "running");
});

test("a create failure never fabricates server ids or loses the draft", () => {
  const failed = withCreateFailure(draft(), "Network request failed: offline");
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason_code, "internal");
  assert.equal(failed.last_error, "Network request failed: offline");
  assert.equal(failed.server_item_id, undefined);
  assert.equal(failed.server_job_id, undefined);
  assert.equal(failed.item_id, "local-1");
});

test("402 keeps the photo as blocked_by_quota instead of failing it", () => {
  const blocked = withQuotaBlock(draft());
  assert.equal(blocked.blocked_by_quota, true);
  assert.equal(blocked.status, "queued");
  assert.equal(blocked.reason_code, undefined);
  assert.equal(blocked.item_id, "local-1");
});

// ---------------------------------------------------------------------------------------------
// Upload / job transitions
// ---------------------------------------------------------------------------------------------

test("upload success unlocks polling; upload failure is retryable", () => {
  const uploaded = withUploadSuccess(reconcileCreate(draft(), CREATE));
  assert.equal(uploaded.upload_state, "uploaded");
  assert.equal(uploaded.status, "running");

  const failed = withUploadFailure(uploaded, "Upload failed: 415");
  assert.equal(failed.upload_state, "failed");
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason_code, "internal");
  assert.equal(failed.last_error, "Upload failed: 415");
});

test("done stores the AssetPack attributes and the measured latency", () => {
  const done = withJobDone(draft({ status: "running", upload_state: "uploaded" }), ATTRS, 1234);
  assert.equal(done.status, "done");
  assert.deepEqual(done.attributes, ATTRS);
  assert.equal(done.job_latency_ms, 1234);
  assert.equal(done.reason_code, undefined);
  assert.equal(done.last_error, undefined);
});

test("failed maps a known reason_code and degrades an unknown one to internal", () => {
  assert.equal(withJobFailed(draft(), "bad_photo").reason_code, "bad_photo");
  assert.equal(withJobFailed(draft(), "low_confidence").reason_code, "low_confidence");
  for (const unknown of ["something_new", null, undefined]) {
    assert.equal(withJobFailed(draft(), unknown).reason_code, "internal");
  }
  assert.equal(coerceReasonCode("vton_rejected"), "vton_rejected");
  assert.equal(coerceReasonCode("nope"), "internal");
});

test("withJobRunning never resurrects a terminal draft", () => {
  const done = draft({ status: "done" });
  assert.equal(withJobRunning(done).status, "done");
  assert.equal(withJobRunning(draft({ status: "running" })).status, "running");
});

test("jobLatencyMs uses finished - started, falls back to updated - created, and clamps", () => {
  const base = {
    id: "j",
    item_id: "i",
    kind: "full",
    state: "done",
    reason_code: null,
    attempts: 1,
    progress: 1,
    error_detail: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:09Z",
    started_at: "2026-01-01T00:00:02Z",
    finished_at: "2026-01-01T00:00:05Z",
  };
  assert.equal(jobLatencyMs(base), 3000);
  assert.equal(jobLatencyMs({ ...base, started_at: null, finished_at: null }), 9000);
  assert.equal(jobLatencyMs({ ...base, finished_at: "not-a-date", updated_at: "nope" }), 0);
  assert.equal(
    jobLatencyMs({ ...base, started_at: base.finished_at, finished_at: base.started_at }),
    0,
    "a clock that runs backwards must not produce a negative latency",
  );
});

// ---------------------------------------------------------------------------------------------
// Resume decisions
// ---------------------------------------------------------------------------------------------

test("resume: no server ids -> create; uploaded -> poll; pending/failed -> create", () => {
  assert.equal(nextLiveStep(draft()), "create");

  const created = reconcileCreate(draft(), CREATE);
  assert.equal(nextLiveStep(created), "create", "pending upload needs a fresh signed URL");

  const uploaded = withUploadSuccess(created);
  assert.equal(nextLiveStep(uploaded), "poll");

  // A failed draft is terminal until the seller taps Retry (same as mock mode); the retry
  // resets status to queued and keeps `upload_state: "failed"`, which then replays the create
  // for a fresh signed URL.
  const uploadFailed = withUploadFailure(created, "boom");
  assert.equal(nextLiveStep(uploadFailed), "none");
  assert.equal(nextLiveStep({ ...uploadFailed, status: "queued" }), "create");

  assert.equal(nextLiveStep(withQuotaBlock(draft())), "none");
  assert.equal(nextLiveStep(draft({ status: "done" })), "none");
  assert.equal(nextLiveStep(draft({ status: "failed" })), "none");
});

// ---------------------------------------------------------------------------------------------
// Retry semantics
// ---------------------------------------------------------------------------------------------

test("retry after a terminal job failure becomes a NEW item, not a re-poll of the dead job", () => {
  const failedJob = {
    ...withJobFailed(withUploadSuccess(reconcileCreate(draft(), CREATE)), "bad_photo"),
  };
  assert.equal(failedJob.status, "failed");
  assert.equal(failedJob.upload_state, "uploaded");

  const retried = retryDraft(failedJob, true);
  assert.equal(retried.status, "queued");
  assert.equal(retried.server_item_id, undefined, "the old server item must not be reused");
  assert.equal(retried.server_job_id, undefined, "the failed job is terminal");
  assert.equal(retried.upload_state, "failed", "forces the create path");
  assert.notEqual(retried.idempotency_key, "upload-12345", "a new key is a new item");
  assert.ok(
    retried.idempotency_key.length >= 8 && retried.idempotency_key.length <= 200,
    "the fresh key must satisfy the API bound",
  );
  assert.equal(retried.item_id, "local-1", "the local screen key is stable");
  assert.equal(nextLiveStep(retried), "create");
});

test("retry of a create/upload failure reuses the key so the replay recovers the item", () => {
  // Bytes never landed: the same create replay returns the same item + a fresh URL.
  const uploadFailed = withUploadFailure(reconcileCreate(draft(), CREATE), "network");
  const retried = retryDraft(uploadFailed, true);
  assert.equal(retried.server_item_id, CREATE.item_id);
  assert.equal(retried.server_job_id, CREATE.job_id);
  assert.equal(retried.idempotency_key, "upload-12345");
  assert.equal(retried.upload_state, "failed");
  assert.equal(nextLiveStep(retried), "create");

  // Create itself failed: no server ids, keep the key for the same recovery rule.
  const createFailed = withCreateFailure(draft(), "transport");
  const retriedCreate = retryDraft(createFailed, true);
  assert.equal(retriedCreate.server_item_id, undefined);
  assert.equal(retriedCreate.idempotency_key, "upload-12345");
});

test("retry in mock mode only rewinds the simulated pipeline", () => {
  const failedMock = draft({ status: "failed", reason_code: "bad_photo" });
  const retried = retryDraft(failedMock, false);
  assert.equal(retried.status, "queued");
  assert.equal(retried.reason_code, undefined);
  assert.equal(retried.idempotency_key, "upload-12345");
});

// ---------------------------------------------------------------------------------------------
// The create body describes the captured photo (E6-T2)
// ---------------------------------------------------------------------------------------------

test("createInputFor describes the draft's own captured bytes", () => {
  const photo = draft({
    photo_content_type: "image/jpeg",
    photo_byte_size: 287,
    photo_sha256: "c39d3e823b0e9af12653da88d5021c6cf0f908ee0ec25d492354ede59a3c8a39",
    photo_filename: "capture.jpg",
  });
  assert.deepEqual(createInputFor(photo), {
    filename: "capture.jpg",
    content_type: "image/jpeg",
    byte_size: 287,
    source_sha256: "c39d3e823b0e9af12653da88d5021c6cf0f908ee0ec25d492354ede59a3c8a39",
  });
});

test("createInputFor never invents a description for a draft with no photo", () => {
  // A mock capture, or a draft persisted before E6-T2. The old code would have sent the 8x8
  // fixture's constants here, which is exactly the bug this ticket removes.
  assert.equal(createInputFor(draft()), null);
  assert.equal(createInputFor(draft({ photo_content_type: "image/jpeg" })), null);
  assert.equal(createInputFor(draft({ photo_byte_size: 10, photo_sha256: "a".repeat(64) })), null);
  assert.equal(
    createInputFor(
      draft({ photo_content_type: "image/jpeg", photo_byte_size: 10 }),
    ),
    null,
  );
});

test("createInputFor rejects a digest or size the API's pattern would 422", () => {
  const base = {
    photo_content_type: "image/jpeg",
    photo_byte_size: 10,
    photo_sha256: "a".repeat(64),
  };
  // Uppercase hex and a short digest both fail `^[0-9a-f]{64}$` in apps/api/requests.py.
  assert.equal(createInputFor(draft({ ...base, photo_sha256: "A".repeat(64) })), null);
  assert.equal(createInputFor(draft({ ...base, photo_sha256: "abc" })), null);
  // Zero / negative / non-finite sizes are refused rather than sent as a 0-byte upload.
  assert.equal(createInputFor(draft({ ...base, photo_byte_size: 0 })), null);
  assert.equal(createInputFor(draft({ ...base, photo_byte_size: -1 })), null);
  assert.equal(createInputFor(draft({ ...base, photo_byte_size: Number.NaN })), null);
  // The default filename is only used when the draft did not store one.
  assert.equal(createInputFor(draft(base)).filename, "capture.jpg");
});

// ---------------------------------------------------------------------------------------------
// Colour cap
// ---------------------------------------------------------------------------------------------

test("colors are capped at the server's maximum of three", () => {
  assert.equal(MAX_COLORS, 3);
  assert.deepEqual(capColors(["black"]), ["black"]);
  assert.deepEqual(capColors(["black", "white", "navy"]), ["black", "white", "navy"]);
  assert.deepEqual(capColors(["black", "white", "navy", "olive"]), [
    "black",
    "white",
    "navy",
  ]);
});

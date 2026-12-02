/**
 * State transitions for the live draft pipeline (E6-T3).
 *
 * These are pure functions. `DraftsProvider` owns the React side (optimistic state, persistence,
 * polling loops); this module owns *what a transition means* for a `DraftItem`, which makes the
 * idempotency and reconciliation rules testable without a renderer.
 *
 * The rules that matter:
 *
 * 1. The local `item_id` is the stable screen key and is NEVER replaced by a server id. The
 *    server's `item_id` / `job_id` go in their own fields.
 * 2. Server ids come from the API only. Nothing here invents one.
 * 3. `idempotency_key` is created once and reused on every retry, so a lost create response
 *    recovers the original item instead of spending a second quota unit.
 * 4. `upload_state` drives resume: `uploaded` means "poll the job"; `pending` / `failed` mean
 *    "replay the create with the stored key to obtain a fresh signed URL, then upload".
 * 5. A 402 is the free-tier wall, not an error: the photo is kept as `blocked_by_quota`.
 */

import {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  IDEMPOTENCY_KEY_MIN_LENGTH,
  isValidIdempotencyKey,
  type CreateItemInput,
  type JobResponse,
} from "./apiCore";
import { DraftItem, ItemAttributes, ReasonCode } from "./types";
import { uuidv4 } from "./uuid";

/** `ItemAttributes.colors` is capped at three by the server (`apps/api/schemas.py`). */
export const MAX_COLORS = 3;

export function capColors(colors: readonly string[]): string[] {
  return colors.length > MAX_COLORS ? colors.slice(0, MAX_COLORS) : [...colors];
}

/**
 * The key to send with `POST /v1/items`.
 *
 * A stored key is reused verbatim as long as it is within the API's 8-200 character bound.
 * Older drafts (persisted before this field existed) or a corrupt value get a fresh key; the
 * caller persists the result before making the request.
 */
export function idempotencyKeyFor(draft: Pick<DraftItem, "idempotency_key">): string {
  const stored = typeof draft.idempotency_key === "string" ? draft.idempotency_key.trim() : "";
  if (isValidIdempotencyKey(stored)) return stored;
  // `uuidv4()` is 36 characters, comfortably inside the bound.
  let generated = uuidv4();
  while (
    generated.length < IDEMPOTENCY_KEY_MIN_LENGTH ||
    generated.length > IDEMPOTENCY_KEY_MAX_LENGTH
  ) {
    generated = uuidv4();
  }
  return generated;
}

/**
 * The `POST /v1/items` body for a draft (E6-T2).
 *
 * Before E6-T2 this was four constants describing a committed 8x8 fixture, so every live
 * upload claimed to be the same 287 bytes. It now has to come from the photo the draft
 * actually holds: `source_sha256` is the API's dedupe key (`apps/api/requests.py`) and
 * `byte_size` is what the worker will read after the PUT, so describing the wrong bytes is a
 * silent data-integrity bug, not a cosmetic one.
 *
 * Returns `null` when the draft has no photo metadata (a mock capture, or a draft persisted
 * before E6-T2). The caller fails that draft instead of inventing values — there is no honest
 * default for a digest.
 */
export function createInputFor(draft: DraftItem): CreateItemInput | null {
  const { photo_content_type: contentType, photo_byte_size: byteSize, photo_sha256: sha } =
    draft;
  if (!contentType || typeof byteSize !== "number" || !sha) return null;
  if (!Number.isFinite(byteSize) || byteSize <= 0) return null;
  if (!/^[0-9a-f]{64}$/.test(sha)) return null;
  return {
    filename: draft.photo_filename ?? "capture.jpg",
    content_type: contentType,
    byte_size: byteSize,
    source_sha256: sha,
  };
}

/** What the resume loop should do for a draft on mount / reconnect. */
export type LiveStep = "none" | "create" | "poll";

export function nextLiveStep(draft: DraftItem): LiveStep {
  if (draft.blocked_by_quota) return "none";
  if (draft.status === "done" || draft.status === "failed") return "none";
  if (draft.server_item_id && draft.server_job_id) {
    return draft.upload_state === "uploaded" ? "poll" : "create";
  }
  return "create";
}

/**
 * What a retry means, per failure point.
 *
 * A job that already ran and failed is terminal: polling the same job can only return the
 * same failure. The honest retry is a **new item** — clear the server ids and mint a new
 * idempotency key, so the next create is a fresh item with its own quota unit (the failed
 * job refunded the unit it spent). Reusing the old key would replay the original create and
 * hand back the very job that failed.
 *
 * A failure *before* the job ran (create request lost, upload transport failed) is the
 * opposite: keep the stored key and server ids, so replaying the create recovers the original
 * item and a fresh signed URL instead of spending a second unit.
 *
 * Mock mode keeps its old meaning — rerun the simulated pipeline — because there is no
 * server job to distinguish.
 */
export function retryDraft(draft: DraftItem, live: boolean): DraftItem {
  const reprocessAsNewItem =
    live &&
    draft.status === "failed" &&
    draft.upload_state === "uploaded" &&
    Boolean(draft.server_item_id) &&
    Boolean(draft.server_job_id);
  return {
    ...draft,
    status: "queued",
    reason_code: undefined,
    retry_count: draft.retry_count + 1,
    blocked_by_quota: false,
    last_error: undefined,
    ...(reprocessAsNewItem
      ? {
          server_item_id: undefined,
          server_job_id: undefined,
          // "failed" (not "uploaded") sends the live pipeline down the create path; the
          // fresh key ensures that create is a new item, not an idempotent replay.
          upload_state: "failed" as const,
          idempotency_key: idempotencyKeyFor({ idempotency_key: "" }),
        }
      : {}),
  };
}

/** `POST /v1/items` succeeded: record the server ids, keep the local key. */
export function reconcileCreate(
  draft: DraftItem,
  response: { item_id: string; job_id: string },
): DraftItem {
  return {
    ...draft,
    server_item_id: response.item_id,
    server_job_id: response.job_id,
    upload_state: "pending",
    status: "running",
    blocked_by_quota: false,
    reason_code: undefined,
    last_error: undefined,
  };
}

/** A create that failed for a reason other than quota; the draft is still kept. */
export function withCreateFailure(draft: DraftItem, message: string): DraftItem {
  return {
    ...draft,
    status: "failed",
    reason_code: "internal",
    last_error: message,
  };
}

/** 402 from `POST /v1/items`: saved, not processed. */
export function withQuotaBlock(draft: DraftItem): DraftItem {
  return {
    ...draft,
    status: "queued",
    blocked_by_quota: true,
    last_error: undefined,
  };
}

/** The bytes landed; the job can now be polled. */
export function withUploadSuccess(draft: DraftItem): DraftItem {
  return {
    ...draft,
    upload_state: "uploaded",
    status: "running",
    last_error: undefined,
  };
}

export function withUploadFailure(draft: DraftItem, message: string): DraftItem {
  return {
    ...draft,
    upload_state: "failed",
    status: "failed",
    reason_code: "internal",
    last_error: message,
  };
}

export function withJobRunning(draft: DraftItem): DraftItem {
  if (draft.status === "done" || draft.status === "failed") return draft;
  return { ...draft, status: "running", last_error: undefined };
}

export function withJobDone(
  draft: DraftItem,
  attributes: ItemAttributes,
  jobLatencyMs?: number,
): DraftItem {
  return {
    ...draft,
    status: "done",
    reason_code: undefined,
    attributes,
    last_error: undefined,
    ...(typeof jobLatencyMs === "number" && jobLatencyMs >= 0
      ? { job_latency_ms: jobLatencyMs }
      : {}),
  };
}

/**
 * What `prettify_latency_ms` and `attrs_latency_ms` measure in LIVE mode (E6-T4).
 *
 * The API exposes ONE job (`kind: "full"` — segment + prettify + attributes) and one
 * `AssetPack`, so the two client intervals cannot both be derived from the job. They are
 * deliberately NOT the same number: `docs/PLAN.md` computes `tool_time_ms` as
 * `prettify_latency_ms + attrs_latency_ms + export_latency_ms`, and `docs/METRICS.md` defines
 * them as different intervals. Putting the full shutter→result wait on BOTH fields would
 * double-count it in tool time and inflate `attrs_p90` past its 8 s gate — the exact "number
 * improves because the data got worse" failure the measurement contract forbids.
 *
 *   prettify = shutter → the `GET /v1/items/{id}` response that carries the result, i.e. the
 *              moment the prettified image and attributes exist in the app. In live mode this
 *              is the whole machine wait: upload + queue + inference + download.
 *   attrs    = NOT measured here. `docs/METRICS.md` defines it as "approve tap → attributes
 *              screen interactive"; this app shows the attributes on the SAME screen as the
 *              prettified image, before the approve tap, so that interval is ~0 and is set by
 *              the approve handler, not faked from the job. Leaving it at its stored value
 *              here avoids inventing a boundary the API does not expose.
 *
 * What is NOT included, deliberately:
 *   - the time the seller spends looking at / editing the screen before deciding (that is
 *     `fields_touched`, not latency);
 *   - the review screen's own paint (it renders synchronously from the stored draft), so the
 *     contract's "on screen" is approximated by "available to the screen". That understates by
 *     at most one render frame and never fabricates a number.
 *
 * Both ends are CLIENT clocks (`DraftItem.shutter_at` at the tap, `Date.now()` when the
 * completing response arrives), so this is a client measurement and is not exposed to
 * server/device clock skew. `finishedAtMs` is therefore the caller's observation time, not
 * `job.finished_at`; the server-side duration is `job_latency_ms`, which is reported separately.
 *
 * Both results are clamped to `>= 0` (the contract bound) and floored to whole milliseconds.
 * When either endpoint is missing or non-finite — a draft captured before this ticket — the
 * function returns `null` and the caller keeps the stored values instead of pretending a
 * zero was measured.
 */
export function liveLatencies(
  shutterAtMs: number | null | undefined,
  finishedAtMs: number | null | undefined,
): { prettify_latency_ms: number } | null {
  if (
    typeof shutterAtMs !== "number" ||
    !Number.isFinite(shutterAtMs) ||
    typeof finishedAtMs !== "number" ||
    !Number.isFinite(finishedAtMs)
  ) {
    return null;
  }
  const elapsed = Math.max(0, Math.floor(finishedAtMs - shutterAtMs));
  return { prettify_latency_ms: elapsed };
}

/**
 * Apply the live latencies to a completed draft.
 *
 * Rules:
 * 1. Never regress: a computed value below what is already stored is ignored (a later resume
 *    that re-reads the job cannot make a finished item look faster).
 * 2. `null` from `liveLatencies` (no shutter timestamp) leaves the stored values untouched.
 * 3. The result is always `>= 0`.
 *
 * This is separate from `withJobDone` so the transition stays the pure status change it was
 * and the timing rule is testable on its own.
 */
export function withLiveLatencies(
  draft: DraftItem,
  latencies: { prettify_latency_ms: number; attrs_latency_ms?: number } | null,
): DraftItem {
  if (!latencies) return draft;
  const prettify = Math.max(0, Math.floor(latencies.prettify_latency_ms));
  // `attrs_latency_ms` is only touched when the caller actually measured the approve-tap
  // interval. Never write the discovery wait into it — see `liveLatencies`.
  return {
    ...draft,
    prettify_latency_ms: Math.max(draft.prettify_latency_ms, prettify),
    ...(typeof latencies.attrs_latency_ms === "number"
      ? {
          attrs_latency_ms: Math.max(
            draft.attrs_latency_ms,
            Math.max(0, Math.floor(latencies.attrs_latency_ms)),
          ),
        }
      : {}),
  };
}

/**
 * `prettify_latency_ms` / `attrs_latency_ms` for a finished live job.
 *
 * Kept as one call so the provider cannot accidentally set one field and forget the other.
 * `shutterAt` is the draft's ISO `shutter_at`; `nowMs` is the local clock read when the
 * completing response arrived. The `job` argument is accepted so the call site reads as
 * "latencies for this job", but no server timestamp is used — see `liveLatencies` for why.
 */
/**
 * `attrs_latency_ms` at the approve tap (E6-T4).
 *
 * `docs/METRICS.md` defines this as "approve tap → attributes screen interactive". In this
 * app the attributes are already rendered on the same screen as the prettified image before
 * the seller taps Approve, so the honest interval is the render that the tap immediately
 * triggers — under one frame, and always `>= 0`. It is measured from a caller-supplied monotonic
 * `startMs`/`endMs` pair rather than copied from the job's discovery wait; that keeps the
 * `attrs_p90 <= 8 s` gate meaningful instead of letting a slow pipeline masquerade as slow
 * seller review time.
 */
export function attrsLatencyMs(startMs: number, endMs: number): number {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 0;
  return Math.max(0, Math.floor(endMs - startMs));
}

export function liveLatenciesForJob(
  shutterAt: string | undefined,
  _job: JobResponse,
  nowMs: number,
): { prettify_latency_ms: number } | null {
  const shutterMs = Date.parse(shutterAt ?? "");
  if (!Number.isFinite(shutterMs)) return null;
  return liveLatencies(shutterMs, nowMs);
}

/** An unknown / absent reason degrades to `internal` — never shown to the seller verbatim. */
export function coerceReasonCode(raw: string | null | undefined): ReasonCode {
  const known: readonly ReasonCode[] = [
    "bad_photo",
    "no_garment",
    "low_confidence",
    "vton_rejected",
    "internal",
  ];
  return typeof raw === "string" && (known as readonly string[]).includes(raw)
    ? (raw as ReasonCode)
    : "internal";
}

export function withJobFailed(
  draft: DraftItem,
  reason: string | null | undefined,
  message?: string,
): DraftItem {
  const reasonCode = coerceReasonCode(reason);
  return {
    ...draft,
    status: "failed",
    reason_code: reasonCode,
    last_error: message ?? `Job failed: ${reasonCode}`,
  };
}

/** Wall-clock job duration from the contract's timestamps; 0 when they are unusable. */
export function jobLatencyMs(job: JobResponse): number {
  const start = Date.parse(job.started_at ?? job.created_at);
  const end = Date.parse(job.finished_at ?? job.updated_at);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.max(0, end - start);
}

/** Message for the UI / `last_error` field. Never a stack trace. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The id an analytics event must carry — the SERVER item id whenever one exists.
 *
 * `POST /v1/events` binds `item_id` to the caller: it looks the uuid up with
 * `repository.get_item(..., user_id=caller.user_id)` and answers **404** for anything it cannot
 * resolve (apps/api/routers/events.py rule 3). The local `DraftItem.item_id` is a client-side
 * screen key that the server has never seen, so emitting it in live mode 404s every event — and
 * the emitter drops a failed send with a console warning (analytics.ts), so the funnel loses the
 * row silently.
 *
 * The reports also join on this id (`activation_items_exported_7d`, `tool_time_ms` per item), so
 * mixing the two ids would split one item into two. One helper, used by every screen, is the only
 * way that cannot drift: the local id is correct exactly when the item never reached the server
 * (mock mode, or a capture that failed before create).
 */
export function eventItemId(item: Pick<DraftItem, "item_id" | "server_item_id">): string {
  const serverId = typeof item.server_item_id === "string" ? item.server_item_id.trim() : "";
  return serverId.length > 0 ? serverId : item.item_id;
}

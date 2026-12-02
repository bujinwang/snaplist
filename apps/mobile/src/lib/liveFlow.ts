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

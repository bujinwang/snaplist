/**
 * On-model honesty rules (E6-T4 follow-up).
 *
 * Two defects lived here:
 *
 *   1. Live mode simulated a render: `requestOnModel` flipped local state to `ready` and wrote
 *      a `mock://onmodel/...` URL, so the seller saw a "ready" slot for an image that does not
 *      exist. The real `POST /v1/items/{id}/on-model` is 501 today (`apps/api/routers/items.py`)
 *      and 402 for a non-Pro caller; both must surface as "not available yet", never as success.
 *   2. A draft persisted from that era can still carry `on_model_state: "ready"` plus a
 *      `mock://` URL. Selecting it in live mode must not render a fake ready state.
 *
 * Pure functions, no React Native imports, so the node suite can pin both rules.
 */

import { ApiError } from "./apiCore";
import type { OnModelState } from "./types";

/** A URL the app invented in mock mode; it can never be a real render. */
export function isMockOnModelUrl(url: string): boolean {
  return /^mock:\/\//i.test(url.trim());
}

/**
 * What the render slot may paint.
 *
 * In live mode `ready` requires at least one real URL. A `ready` state whose URLs are all
 * `mock://` (a draft written by the old simulation) degrades to `not_requested` — the honest
 * answer, because no render happened. Mock mode is untouched.
 */
export function visibleOnModelState(
  state: OnModelState,
  urls: readonly string[],
  live: boolean,
): OnModelState {
  if (state !== "ready") return state;
  if (!live) return "ready";
  return urls.some((url) => !isMockOnModelUrl(url)) ? "ready" : "not_requested";
}

/**
 * Seller-facing copy for a failed on-model request.
 *
 * 501 (`not_implemented`) and 402 (`plan_required`) both mean "this feature is not available to
 * you yet". The server's own message for the 501 names FASHN/worker internals, which must not
 * reach a seller; CONTRACTS §6 also forbids rendering a `reason_code`. Every other failure gets
 * one neutral line that never claims a credit was used when the request never started.
 */
export function onModelFailureMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (
      error.status === 501 ||
      error.status === 402 ||
      error.code === "not_implemented" ||
      error.isQuotaExceeded
    ) {
      return "On-model rendering is not available yet. Nothing was charged.";
    }
    if (error.status === 0) {
      return "We couldn't reach the server, so no render was started. Check your connection and try again.";
    }
  }
  return "We couldn't start the on-model render. Nothing was charged — try again.";
}

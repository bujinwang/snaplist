/**
 * Live export outcomes (E6-T4) — the "attempt is not success" rule, as a pure function.
 *
 * `docs/CONTRACTS.md` §7 draws a hard line between the two export events:
 *
 *   - `export_clicked`  = the seller ASKED for a file (attempt). Always emitted on tap.
 *   - `export_delivered` = a file was ACTUALLY produced. Never emitted on a failure.
 *
 * The gap between them is the export-failure rate, a required observable, so collapsing the two
 * (or emitting `delivered` optimistically before the request settles) deletes the evidence the
 * event pair exists to carry and inflates activation. `Export.tsx` owns the React/track calls;
 * this module owns *what happened*, so the rule can be proven without a renderer — the same split
 * as `liveFlow.ts`.
 *
 * No Expo / React Native imports: the node suite compiles this file directly.
 */

import {
  ApiError,
  ExportDispatchCancelled,
  type ApiClient,
  type CreateExportInput,
  type ExportBatchResponse,
  type MarketplaceWire,
  type PaywallVariantWire,
} from "./apiCore";
import { deliveryNotSavedMessage, type CsvDelivery } from "./delivery";
import { quotaFromErrorDetails, type QuotaInfo } from "./quota";
import { isSingleItemExport } from "./exportResponse";

/** The file the export produced, with everything the `export_delivered` event needs. */
export interface DeliveredExport {
  csv: string;
  /** Data rows in the validated file (header excluded): exactly one. */
  row_count: number;
  /** UTF-8 byte length of the CSV, for `export_delivered.bytes`. */
  bytes: number;
  requires_manual_columns: string[];
  refused: ExportBatchResponse["refused"];
  warnings: string[];
}

export type LiveExportOutcome =
  | { ok: true; delivered: DeliveredExport }
  | { ok: false; message: string };

/**
 * UTF-8 byte length of a string.
 *
 * Deliberately NOT `Blob`/`TextEncoder`: Hermes support for the former is uneven, and
 * `csvBytes` in `./csv` is the same walk used for the mock path, so the two paths report
 * comparable numbers. A surrogate pair (an emoji in a description) counts as one 4-byte
 * code point rather than two 3-byte halves.
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      // High surrogate: consume the low surrogate and count the pair as one 4-byte point.
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * A resolved single-item export is deliverable only if the response metadata
 * names exactly our requested item at zero-based row 0, has no refusals and
 * the CSV contains a header plus exactly one well-formed logical data row.
 * Runtime JSON is not trusted merely because the transport is typed.
 */
export function describeExport(batch: unknown, requestedItemId: string): LiveExportOutcome {
  if (!isSingleItemExport(batch, requestedItemId)) {
    return {
      ok: false,
      message: "We couldn't verify the export response, so nothing was shared or copied. Try again.",
    };
  }
  return {
    ok: true,
    delivered: {
      csv: batch.csv,
      row_count: 1,
      bytes: utf8ByteLength(batch.csv),
      requires_manual_columns: batch.requires_manual_columns,
      refused: batch.refused,
      warnings: batch.warnings,
    },
  };
}

/**
 * The seller-facing failure message for a rejected export.
 *
 * Never a `reason_code` and never a stack trace (`CONTRACTS.md` §6). The server's own message is
 * used when it is an `ApiError`, because the export route writes it for a human (for example the
 * all-refused 422 names the missing fields in `details`).
 */
export function describeExportFailure(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.isQuotaExceeded) {
      return "You've hit your free export limit. Upgrade to keep exporting.";
    }
    if (error.status === 0) {
      return "We couldn't reach the server, so no file was produced. Check your connection and try again.";
    }
    // The all-refused 422 names the blocking fields in `details` — tell the seller which
    // attributes to fill instead of only "insufficient_data" (which never renders).
    const missing = error.details?.missing_fields?.trim();
    if (error.status === 422 && missing) {
      const fields = missing.split(",").filter((f) => f.length > 0).join(", ");
      return `This item is missing details the marketplace needs: ${fields}. Fill them in and try again.`;
    }
    if (error.message) return error.message;
  }
  return "We couldn't produce the file. This is our fault, not yours — try again.";
}

/**
 * Map a draft's local `marketplace` state to the frozen wire value. The app's
 * `MarketplaceId` and the API's `Marketplace` enum are the same three literals today; this
 * function is the single place that assumption lives, so a future rename fails to compile here
 * instead of silently sending an unknown value.
 */
export function toMarketplaceWire(
  marketplace: "ebay" | "poshmark" | "vinted",
): "ebay" | "poshmark" | "vinted" {
  return marketplace;
}

// ---------------------------------------------------------------------------
// The live export run — event ordering, testable without a renderer
// ---------------------------------------------------------------------------

/** The fields `Export.tsx` passes to `track()`; the screen owns the emitter itself. */
export interface ExportEventSink {
  clicked(fields: {
    item_id: string;
    marketplace: MarketplaceWire;
    row_count: number;
    export_latency_ms: number;
  }): void;
  delivered(fields: {
    item_id: string;
    marketplace: MarketplaceWire;
    row_count: number;
    bytes: number;
    delivery_latency_ms: number;
  }): void;
}

export type LiveExportResult =
  | { ok: true; delivered: DeliveredExport }
  | {
      ok: false;
      message: string;
      quotaExceeded: boolean;
      /**
       * The server DID produce a file, but handing it to the seller did not complete (share
       * dismissed / clipboard refused). The CSV may still be shown, but no `export_delivered`
       * was emitted.
       */
      fileProduced?: DeliveredExport;
      cancelled?: boolean;
      /** The 402's own `plan` / `limit` / `used`, when it carried them. */
      quota?: QuotaInfo | null;
    };

/** Only the one client method this flow needs, so a test can pass a plain object. */
export type ExportClient = Pick<ApiClient, "createExport">;

/**
 * Run one live export and emit exactly the events that happened.
 *
 * Ordering is the contract (`docs/CONTRACTS.md` §7):
 *   1. `export_clicked` fires FIRST, before the request — it records the attempt, and the
 *      unmatched-click gap is the export-failure rate. A click that never reaches the server
 *      still counts as an attempt.
 *   2. `export_delivered` fires ONLY after a validated single-item file came back **and** `delivery`
 *      resolved as `delivered`. A server JSON body is not a file the seller can take: a
 *      dismissed share sheet or a refused clipboard write emits `export_clicked` alone, which
 *      is exactly the failure the event pair exists to expose.
 *
 * `delivery` is injected so the native share sheet / web clipboard is replaceable in tests.
 * `now` is injectable so a test can pin latencies; the default is the wall clock.
 */
export async function runLiveExport(params: {
  client: ExportClient;
  itemId: string;
  marketplace: MarketplaceWire;
  sink: ExportEventSink;
  delivery: CsvDelivery;
  now?: () => number;
  /** False once the original local export intent is no longer current. */
  isCurrent?: () => boolean;
  /** Locally observed identity at the start of the export, not provider-verified. */
  expectedUserId?: string | null;
}): Promise<LiveExportResult> {
  const { client, itemId, marketplace, sink, delivery } = params;
  const now = params.now ?? (() => Date.now());
  const start = now();
  const current = params.isCurrent ?? (() => true);
  const stale = (): LiveExportResult => ({
    ok: false, message: "Export selection or sign-in changed. No new delivery was initiated.",
    quotaExceeded: false, cancelled: true,
  });
  if (!current()) return stale();

  // "tap -> rows previewed" (docs/PLAN.md). The preview is already on screen when the seller
  // taps, so this is the elapsed time to the request; it is the same near-zero number the mock
  // path reports, and tool time uses it unchanged.
  sink.clicked({
    item_id: itemId,
    marketplace,
    row_count: 1,
    export_latency_ms: now() - start,
  });

  let batch: ExportBatchResponse;
  try {
    const input: CreateExportInput = { marketplace, item_ids: [itemId] };
    batch = await client.createExport(input, { isCurrent: current, expectedUserId: params.expectedUserId });
  } catch (error) {
    if (error instanceof ExportDispatchCancelled || !current()) return stale();
    return {
      ok: false,
      message: describeExportFailure(error),
      quotaExceeded: error instanceof ApiError && error.isQuotaExceeded,
      quota: error instanceof ApiError ? quotaFromErrorDetails(error.details) : null,
    };
  }

  if (!current()) return stale();
  const outcome = describeExport(batch, itemId);
  if (!outcome.ok) {
    return { ok: false, message: outcome.message, quotaExceeded: false };
  }

  const file = outcome.delivered;
  const handedOver = await delivery.deliver({
    csv: file.csv,
    title: `SnapList ${marketplace} CSV`,
  });
  // An OS action already invoked cannot in general be recalled. Do not
  // attribute its completion to a changed or abandoned selection.
  if (!current()) return {
    ok: false, message: "Export selection changed during delivery. Check any share or clipboard action already started.",
    quotaExceeded: false, cancelled: true,
  };
  if (handedOver.status !== "delivered") {
    // The file exists server-side but the seller does not have it. No `export_delivered`.
    return {
      ok: false,
      message: handedOver.message ?? deliveryNotSavedMessage(handedOver.status),
      quotaExceeded: false,
      fileProduced: file,
      cancelled: handedOver.status === "cancelled",
    };
  }

  sink.delivered({
    item_id: itemId,
    marketplace,
    row_count: file.row_count,
    bytes: file.bytes,
    delivery_latency_ms: now() - start,
  });
  return { ok: true, delivered: file };
}

// ---------------------------------------------------------------------------
// The paywall variant read
// ---------------------------------------------------------------------------

/** Only the one client method this flow needs, so a test can pass a plain object. */
export type PaywallClient = Pick<ApiClient, "getPaywallVariant">;

export type PaywallVariantRead =
  | { ok: true; variant: PaywallVariantWire }
  | { ok: false };

/**
 * Read the sticky server variant once, for one paywall show.
 *
 * Returns `{ok: false}` — never a guessed variant — on a rejected request OR a malformed body.
 * The caller must treat that as "no impression for this show": attributing an impression to a
 * variant the server did not assign is the exact failure ADR-005 §2 forbids, and a missing
 * impression undercounts honestly where a wrong one lies.
 */
export async function readPaywallVariant(
  client: PaywallClient,
): Promise<PaywallVariantRead> {
  try {
    const response = await client.getPaywallVariant();
    if (isPaywallVariant(response.variant)) {
      return { ok: true, variant: response.variant };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

/** Runtime guard: the route's pattern is `^[abc]$`, but a proxy or a bug must not crash a render. */
export function isPaywallVariant(value: unknown): value is PaywallVariantWire {
  return value === "a" || value === "b" || value === "c";
}

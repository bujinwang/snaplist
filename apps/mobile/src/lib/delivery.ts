/**
 * Handing a produced CSV to the seller — the delivery half of `export_delivered`.
 *
 * `docs/CONTRACTS.md` §7 is explicit that `export_clicked` is the attempt and
 * `export_delivered` means the seller **has** the file. The server returning JSON is neither:
 * until a share sheet completes or a clipboard write succeeds, the seller has a string on a
 * screen and no way to take it. This module defines the small injectable interface that
 * `runLiveExport` (and the screen) uses, plus the clipboard half of the web adapter, so the
 * "did they actually get it?" decision is testable without a renderer or a device.
 *
 * Deliberately no React Native imports: the node suite compiles this file directly. The native
 * `Share` adapter lives in `./nativeDelivery`, one layer up, because only it needs the platform
 * module.
 */

/** What actually happened when we tried to hand the file over. */
export type DeliveryStatus = "delivered" | "cancelled" | "failed";

export interface DeliveryResult {
  status: DeliveryStatus;
  /**
   * Seller-facing explanation for a non-delivery. Never a `reason_code`, never a stack trace
   * (`docs/CONTRACTS.md` §6). A caller that omits it gets the neutral default below.
   */
  message?: string;
}

/** The operation the export flow waits on before it may emit `export_delivered`. */
export interface CsvDelivery {
  deliver(input: { csv: string; title: string }): Promise<DeliveryResult>;
}

/** The slice of `navigator.clipboard` the web fallback uses. Structural so tests stay headless. */
export interface ClipboardLike {
  writeText(text: string): Promise<void>;
}

/**
 * Web delivery: copy the CSV to the clipboard.
 *
 * Deliberately guarded: `navigator.clipboard` is absent on insecure origins and on browsers
 * that never implemented it, and `writeText` rejects on a denied permission. Both outcomes are
 * `failed` with honest copy — never `delivered` — because claiming a copy that did not happen
 * is the same defect as claiming a file that was never written. The CSV is already rendered on
 * screen, so the fallback message points at it rather than inventing another mechanism.
 */
export async function copyToClipboard(
  csv: string,
  clipboard: ClipboardLike | null | undefined,
): Promise<DeliveryResult> {
  if (!clipboard || typeof clipboard.writeText !== "function") {
    return {
      status: "failed",
      message:
        "This browser can't copy automatically. Select the CSV above and copy it yourself.",
    };
  }
  try {
    await clipboard.writeText(csv);
    return { status: "delivered" };
  } catch {
    return {
      status: "failed",
      message: "We couldn't copy the CSV. Select it above and copy it yourself.",
    };
  }
}

/** Neutral, seller-facing copy for a delivery that did not complete. Never a `reason_code`. */
export function deliveryNotSavedMessage(status: DeliveryStatus): string {
  if (status === "cancelled") {
    return "Sharing was cancelled, so the file was not saved. Tap again to share the CSV.";
  }
  return "We couldn't hand you the file, so nothing was saved. Tap again to try.";
}

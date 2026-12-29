/**
 * Seller-facing item selection for export. Never fall back to an unrelated
 * garment when a reviewed/selected local item is missing or unready.
 */
import type { MarketplaceWire } from "./apiCore";
import type { DraftItem } from "./types";

/** Ready for export means the same completed/non-quota-blocked status as Review. */
export function selectExportDraft(
  items: readonly DraftItem[],
  requestedId: string | null,
): DraftItem | null {
  const eligible = items.filter((item) => item.status === "done" && !item.blocked_by_quota);
  if (requestedId !== null) {
    return eligible.find((item) => item.item_id === requestedId) ?? null;
  }
  // On entry from the top-level tab, the sole ready item is unambiguous.
  // With several items, require the seller to choose instead of guessing.
  return eligible.length === 1 ? eligible[0] ?? null : null;
}

/** A stale async result must not be shown under another garment or marketplace. */
export interface ExportSelection {
  localItemId: string;
  serverItemId: string | null;
  marketplace: MarketplaceWire;
}

export function exportSelectionFor(
  item: DraftItem | null,
  marketplace: MarketplaceWire,
): ExportSelection | null {
  return item
    ? {
        localItemId: item.item_id,
        serverItemId: item.server_item_id ?? null,
        marketplace,
      }
    : null;
}

export function sameExportSelection(
  a: ExportSelection | null,
  b: ExportSelection | null,
): boolean {
  return (
    a !== null &&
    b !== null &&
    a.localItemId === b.localItemId &&
    a.serverItemId === b.serverItemId &&
    a.marketplace === b.marketplace
  );
}

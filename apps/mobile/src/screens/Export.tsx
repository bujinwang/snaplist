/**
 * E6-T4 — Export.
 *
 * Marketplace picker (ebay / poshmark / vinted) with an honest copy-fallback note
 * for the two that have no verified bulk CSV in v1 (E7-T2). Shows a preview of the
 * CSV rows that will be written and a share/copy action.
 *
 * Two modes, chosen by `hasApi` (`API_BASE` set):
 *
 * - **mock** (no backend): preview and "file" come from `buildCsvPreview` — the standalone
 *   illustrative mapper in `../lib/csv`, deliberately labelled mock in the UI. Free tier is
 *   capped at 3 exports client-side, then the `export_limit` wall.
 * - **live** (`API_BASE` set): the file comes from `POST /v1/exports` (the real, byte-verified
 *   marketplace mappers behind `packages/shared`). The preview shown BEFORE the tap is still the
 *   mock one — that is the only offline estimator the app has — and is replaced by the server's
 *   CSV the moment it arrives. The server enforces its own plan limits; the mock counter is not
 *   consulted, and a 402 is surfaced as the export-limit wall.
 *
 * Events (docs/CONTRACTS.md §7 — "attempt is not success"):
 *   - `export_clicked` (`export_latency_ms`) fires when the seller asks, before any request.
 *   - `export_delivered` (`bytes`, `delivery_latency_ms`) fires ONLY when the seller actually
 *     HAS the file: the share sheet resolved as shared, or the web clipboard write succeeded.
 *     A server JSON body alone is not delivered — a dismissed share or a visible CSV on screen
 *     has not given the seller anything to upload. That gap is the export-failure rate.
 * The free-tier wall emits `paywall_impression` with `trigger: export_limit`.
 */

import React, { useMemo, useRef, useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";

import { useDrafts } from "../offline/DraftsProvider";
import { useNav } from "../navigation/NavContext";
import type { DraftItem } from "../lib/types";
import {
  exportSelectionFor,
  sameExportSelection,
  selectExportDraft,
  type ExportSelection,
} from "../lib/exportSelection";
import { PaywallCard } from "./Paywall";
import { buildCsvPreview, csvBytes } from "../lib/csv";
import { hasApi } from "../lib/env";
import { api } from "../lib/api";
import { eventItemId } from "../lib/liveFlow";
import {
  runLiveExport,
  toMarketplaceWire,
  type ExportEventSink,
} from "../lib/exportFlow";
import { createCsvDelivery } from "../lib/nativeDelivery";
import type { QuotaInfo } from "../lib/quota";
import { MarketplaceId, track } from "../lib/analytics";

const MARKETPLACES: ReadonlyArray<{
  id: MarketplaceId;
  label: string;
  note?: string;
}> = [
  { id: "ebay", label: "eBay" },
  {
    id: "poshmark",
    label: "Poshmark",
    note: "No official bulk CSV in v1 — copy/paste assist (E7-T2).",
  },
  {
    id: "vinted",
    label: "Vinted",
    note: "Bulk path varies by country — copy/paste assist (E7-T2).",
  },
];

const MOCK_EXPORT_LIMIT = 3;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The live export produced a file this render should show instead of the preview. */
interface DeliveredView {
  csv: string;
  bytes: number;
  rowCount: number;
  requiresManualColumns: string[];
  refusedCount: number;
  warnings: string[];
}

export function ExportScreen(): JSX.Element {
  const drafts = useDrafts();
  const nav = useNav();

  const reviewable = useMemo(
    () =>
      drafts.items.filter((it) => it.status === "done" && !it.blocked_by_quota),
    [drafts.items],
  );

  const [marketplace, setMarketplace] = useState<MarketplaceId>("ebay");
  const [copied, setCopied] = useState(false);
  const [showLimitWall, setShowLimitWall] = useState(false);
  const [exportCount, setExportCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const exportInFlight = useRef(false);
  const [outcomeFor, setOutcomeFor] = useState<ExportSelection | null>(null);
  const [liveFailure, setLiveFailure] = useState<string | null>(null);
  const [delivered, setDelivered] = useState<DeliveredView | null>(null);
  /** The 402's own plan/limit/used, so the wall shows this seller's ceiling. */
  const [quotaWallInfo, setQuotaWallInfo] = useState<QuotaInfo | null>(null);
  /** The real platform hand-off (share sheet / clipboard), injected into `runLiveExport`. */
  const delivery = useMemo(() => createCsvDelivery(), []);

  const selectedItem = selectExportDraft(reviewable, nav.exportItemId);
  const visibleOutcome = sameExportSelection(
    outcomeFor,
    exportSelectionFor(selectedItem, marketplace),
  );
  // An in-flight response may complete after the selected item's readiness
  // or server binding changes. Never show its data as another item's CSV.
  const selectedDelivered = visibleOutcome ? delivered : null;
  const selectedCopied = visibleOutcome && copied;
  const selectedFailure = visibleOutcome ? liveFailure : null;

  // Preview before the tap. In live mode this is the offline estimator; the real CSV replaces
  // it once the server answers (below).
  const previewCsv = useMemo<string>(() => {
    if (!selectedItem) return "";
    return buildCsvPreview([selectedItem], marketplace);
  }, [selectedItem, marketplace]);

  const shownCsv = selectedDelivered?.csv ?? previewCsv;

  const note = MARKETPLACES.find((m) => m.id === marketplace)?.note;

  /** Live path: POST /v1/exports, then delivered-only-on-success (see `runLiveExport`). */
  const handleLiveExport = async (
    item: DraftItem,
    market: MarketplaceId,
  ): Promise<void> => {
    const serverItemId = item.server_item_id;
    if (!serverItemId) {
      setLiveFailure(
        "This item has not reached the server yet. Wait for it to finish processing, then try again.",
      );
      return;
    }

    const sink: ExportEventSink = {
      clicked: (fields) => track("export_clicked", fields),
      delivered: (fields) => track("export_delivered", fields),
    };

    const result = await runLiveExport({
      client: api,
      itemId: serverItemId,
      marketplace: toMarketplaceWire(market),
      sink,
      delivery,
    });
    if (!result.ok) {
      // No delivery: `export_clicked` stands alone; `export_delivered` was not emitted.
      if (result.quotaExceeded) {
        setQuotaWallInfo(result.quota ?? null);
        setShowLimitWall(true);
      }
      // The server may still have produced a file; show its CSV so the seller can read it,
      // but `copied` stays false and the copy says the hand-off did not complete.
      if (result.fileProduced) {
        const file = result.fileProduced;
        setDelivered({
          csv: file.csv,
          bytes: file.bytes,
          rowCount: file.row_count,
          requiresManualColumns: file.requires_manual_columns,
          refusedCount: file.refused.length,
          warnings: file.warnings,
        });
      }
      setLiveFailure(result.message);
      return;
    }
    const file = result.delivered;
    setDelivered({
      csv: file.csv,
      bytes: file.bytes,
      rowCount: file.row_count,
      requiresManualColumns: file.requires_manual_columns,
      refusedCount: file.refused.length,
      warnings: file.warnings,
    });
    // Only now did the seller actually receive the file (share resolved / clipboard wrote).
    setCopied(true);
  };

  /** Mock path: simulated behavior only (no backend). */
  const handleMockExport = async (
    item: DraftItem,
    market: MarketplaceId,
  ): Promise<void> => {
    if (!drafts.isPro && exportCount >= MOCK_EXPORT_LIMIT) {
      // Publish the mock cap as data instead of hardcoding it in the wall copy.
      setQuotaWallInfo({
        plan: "free",
        limit: MOCK_EXPORT_LIMIT,
        used: exportCount,
        remaining: 0,
      });
      setShowLimitWall(true);
      return;
    }
    const start = Date.now();
    const preview = buildCsvPreview([item], market);
    const exportLatency = Date.now() - start;

    track("export_clicked", {
      item_id: eventItemId(item),
      marketplace: market,
      row_count: 1,
      export_latency_ms: exportLatency,
    });

    await delay(300); // simulate writing/downloading the file
    const bytes = csvBytes(preview);
    track("export_delivered", {
      item_id: eventItemId(item),
      marketplace: market,
      row_count: 1,
      bytes,
      delivery_latency_ms: Date.now() - start,
    });

    setCopied(true);
    setExportCount((c) => c + 1);
  };

  const clearOutcome = (): void => {
    setOutcomeFor(null);
    setCopied(false);
    setDelivered(null);
    setLiveFailure(null);
  };

  const handleExport = async (): Promise<void> => {
    // A ref guards two presses before React commits the disabled button.
    if (!selectedItem || exportInFlight.current) return;
    const item = selectedItem;
    const market = marketplace;
    exportInFlight.current = true;
    setBusy(true);
    clearOutcome();
    setOutcomeFor(exportSelectionFor(item, market));
    setQuotaWallInfo(null);
    // A single automatically selected item becomes an explicit choice as
    // soon as the seller exports it, even if the draft queue later changes.
    nav.navigate("export", item.item_id);
    try {
      if (hasApi) await handleLiveExport(item, market);
      else await handleMockExport(item, market);
    } catch {
      // A delivery adapter exception must not leave Export locked forever
      // or imply a successful delivery.
      setLiveFailure("We couldn't complete the export. Check your item and try again.");
    } finally {
      exportInFlight.current = false;
      setBusy(false);
    }
  };

  const canExport = !busy && selectedItem !== null;
  const missingRequestedItem = nav.exportItemId !== null && selectedItem === null;

  return (
    <View style={styles.body}>
      <Text style={styles.h}>Export</Text>

      {showLimitWall ? (
        <PaywallCard
          trigger="export_limit"
          quota={quotaWallInfo ?? drafts.quota}
          onUpgrade={drafts.upgradeToPro}
          onDismiss={() => setShowLimitWall(false)}
        />
      ) : null}

      {reviewable.length === 0 ? (
        <Text style={styles.empty}>
          {missingRequestedItem
            ? "The item you selected is no longer ready to export. Return to Review or Drafts."
            : "Nothing to export yet. Capture and review an item first."}
        </Text>
      ) : (
        <ScrollView style={styles.scroll}>
          {/* Marketplace picker */}
          <Text style={styles.sectionTitle}>Marketplace</Text>
          <View style={styles.optionRow}>
            {MARKETPLACES.map((m) => (
              <Pressable
                key={m.id}
                style={({ pressed }) => [
                  styles.opt,
                  marketplace === m.id && styles.optSelected,
                  pressed && styles.pressed,
                ]}
                accessibilityRole="button"
                accessibilityState={{ selected: marketplace === m.id, disabled: busy }}
                disabled={busy}
                onPress={() => {
                  if (exportInFlight.current) return;
                  setMarketplace(m.id);
                  clearOutcome();
                }}
              >
                <Text
                  style={
                    marketplace === m.id ? styles.optTextSelected : styles.optText
                  }
                >
                  {m.label}
                </Text>
              </Pressable>
            ))}
          </View>
          {note ? <Text style={styles.note}>{note}</Text> : null}

          {/* Item selector */}
          <Text style={styles.sectionTitle}>Item</Text>
          <View style={styles.optionRow}>
            {reviewable.map((it, idx) => (
              <Pressable
                key={it.item_id}
                style={({ pressed }) => [
                  styles.opt,
                  selectedItem?.item_id === it.item_id && styles.optSelected,
                  pressed && styles.pressed,
                ]}
                accessibilityRole="button"
                accessibilityLabel={`Select item ${idx + 1}`}
                accessibilityState={{ selected: selectedItem?.item_id === it.item_id, disabled: busy }}
                disabled={busy}
                onPress={() => {
                  if (exportInFlight.current) return;
                  nav.navigate("export", it.item_id);
                  clearOutcome();
                }}
              >
                <Text
                  style={
                    selectedItem?.item_id === it.item_id
                      ? styles.optTextSelected
                      : styles.optText
                  }
                >
                  #{idx + 1}
                </Text>
              </Pressable>
            ))}
          </View>

          {selectedItem === null ? (
            <Text style={styles.note} accessibilityLiveRegion="polite">
              {missingRequestedItem
                ? "The item you selected is no longer ready. Choose another completed item."
                : "Choose the item you want to export."}
            </Text>
          ) : null}

          {/* CSV preview (live: the server's file once delivered) */}
          <Text style={styles.sectionTitle}>
            {selectedDelivered
              ? selectedCopied
                ? "Exported CSV"
                : "CSV from the server"
              : "CSV preview"}
          </Text>
          <ScrollView style={styles.csvBox} horizontal>
            <Text style={styles.csv}>{shownCsv || "(no item selected)"}</Text>
          </ScrollView>

          <Pressable
            style={({ pressed }) => [
              styles.exportBtn,
              (!canExport || busy) && styles.exportBtnDisabled,
              pressed && styles.pressed,
            ]}
            accessibilityRole="button"
            accessibilityState={{ disabled: !canExport }}
            disabled={!canExport || busy}
            onPress={() => void handleExport()}
          >
            <Text style={styles.exportBtnText}>
              {busy
                ? "Exporting…"
                : selectedCopied
                  ? (hasApi ? "Shared / copied. Export again" : "Demo complete. Simulate again")
                  : (hasApi ? "Copy / share CSV" : "Simulate CSV export")}
            </Text>
          </Pressable>

          {selectedFailure ? <Text style={styles.failure} accessibilityLiveRegion="polite">{selectedFailure}</Text> : null}

          {selectedDelivered && selectedCopied ? (
            <Text style={styles.copied}>
              {`Export complete (${selectedDelivered.bytes} bytes, ${selectedDelivered.rowCount} ${
                selectedDelivered.rowCount === 1 ? "row" : "rows"
              }).`}
              {selectedDelivered.refusedCount > 0
                ? ` ${selectedDelivered.refusedCount} item${
                    selectedDelivered.refusedCount === 1 ? "" : "s"
                  } could not be exported.`
                : ""}
              {selectedDelivered.requiresManualColumns.length > 0
                ? ` Fill these columns before uploading: ${selectedDelivered.requiresManualColumns.join(", ")}.`
                : ""}
              {selectedDelivered.warnings.length > 0
                ? ` ${selectedDelivered.warnings.join(" ")}`
                : ""}
            </Text>
          ) : null}

          {!hasApi && selectedCopied ? (
            <Text style={styles.copied}>
              Mock write complete ({csvBytes(shownCsv)} bytes). No real file is written in
              mock mode; live mode uses the OS share sheet / clipboard.
            </Text>
          ) : null}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  body: {
    flex: 1,
    padding: 16,
  },
  h: {
    fontSize: 24,
    fontWeight: "700",
    color: "#151515",
  },
  empty: {
    marginTop: 16,
    fontSize: 14,
    color: "#6B6B6B",
  },
  scroll: {
    marginTop: 8,
  },
  sectionTitle: {
    marginTop: 16,
    fontSize: 15,
    fontWeight: "700",
    color: "#151515",
  },
  optionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    marginTop: 8,
  },
  opt: {
    paddingVertical: 6,
    paddingHorizontal: 14,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#D8D6D1",
    backgroundColor: "#FFFFFF",
  },
  optSelected: {
    backgroundColor: "#151515",
    borderColor: "#151515",
  },
  optText: {
    fontSize: 13,
    color: "#151515",
  },
  optTextSelected: {
    fontSize: 13,
    color: "#FFFFFF",
    fontWeight: "700",
  },
  note: {
    marginTop: 6,
    fontSize: 12,
    color: "#9A6B00",
  },
  csvBox: {
    marginTop: 8,
    maxHeight: 160,
    backgroundColor: "#1E1E1E",
    borderRadius: 8,
    padding: 10,
  },
  csv: {
    color: "#9EFFB0",
    fontSize: 12,
    fontFamily: "Courier",
  },
  exportBtn: {
    marginTop: 16,
    backgroundColor: "#151515",
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: "center",
  },
  exportBtnDisabled: {
    opacity: 0.4,
  },
  exportBtnText: {
    color: "#FFFFFF",
    fontSize: 15,
    fontWeight: "700",
  },
  failure: {
    marginTop: 8,
    fontSize: 12,
    color: "#B00020",
  },
  copied: {
    marginTop: 8,
    fontSize: 12,
    color: "#6B6B6B",
  },
  pressed: {
    opacity: 0.85,
  },
});

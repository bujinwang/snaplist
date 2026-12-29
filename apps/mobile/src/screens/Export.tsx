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

import React, { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Pressable,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";

import { useAuth } from "../auth/AuthProvider";
import { useDrafts } from "../offline/DraftsProvider";
import { MOCK_EXPORT_LIMIT } from "../offline/mockExportUsage";
import { radioKeyboard, type RadioKeyboardEvent } from "../lib/radioKeyboard";
import type { ExportLease } from "../lib/exportRequest";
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
  const auth = useAuth();
  const nav = useNav();

  const reviewable = useMemo(
    () =>
      drafts.items.filter((it) => it.status === "done" && !it.blocked_by_quota),
    [drafts.items],
  );

  const [marketplace, setMarketplace] = useState<MarketplaceId>("ebay");
  const marketplaceRef = useRef<MarketplaceId>("ebay");
  const [copied, setCopied] = useState(false);
  const [showLimitWall, setShowLimitWall] = useState(false);
  const coordinator = nav.exportRequests;
  const busy = useSyncExternalStore(coordinator.subscribe, coordinator.busy, coordinator.busy);
  const leaseRef = useRef<ExportLease | null>(null);
  const outcomeRef = useRef<ExportSelection | null>(null);
  const requestUserRef = useRef<string | null>(null);
  const [outcomeFor, setOutcomeFor] = useState<ExportSelection | null>(null);
  const [liveFailure, setLiveFailure] = useState<string | null>(null);
  const [delivered, setDelivered] = useState<DeliveredView | null>(null);
  /** The 402's own plan/limit/used, so the wall shows this seller's ceiling. */
  const [quotaWallInfo, setQuotaWallInfo] = useState<QuotaInfo | null>(null);
  /** The real platform hand-off (share sheet / clipboard), injected into `runLiveExport`. */
  const delivery = useMemo(() => createCsvDelivery(), []);

  const selectedItem = selectExportDraft(reviewable, nav.exportItemId);

  // Observe queue commits synchronously (before React's next render) so a
  // changed and immediately restored draft still invalidates its old lease.
  useLayoutEffect(() => {
    const unsubscribe = drafts.subscribeItemChanges(() => {
      const expected = outcomeRef.current;
      if (!expected) return;
      const latest = drafts.getCurrentItems().find(it => it.item_id === expected.localItemId) ?? null;
      if (!sameExportSelection(expected, exportSelectionFor(latest, expected.marketplace))) {
        if (leaseRef.current) coordinator.invalidate(leaseRef.current);
        clearOutcome();
      }
    });
    return () => {
      unsubscribe();
      // A new Export screen can mount while this old promise is draining.
      // Its request is still locked, but may never initiate new delivery.
      if (leaseRef.current) coordinator.invalidate(leaseRef.current);
    };
  }, [coordinator, drafts.getCurrentItems, drafts.subscribeItemChanges]);

  // An account change invalidates earlier visible output as well as delivery.
  useLayoutEffect(() => {
    if (outcomeRef.current && requestUserRef.current !== auth.userId) {
      if (leaseRef.current) coordinator.invalidate(leaseRef.current);
      clearOutcome();
    }
  }, [auth.userId, coordinator]);

  const isLeaseCurrent = (lease: ExportLease): boolean => {
    const target = nav.getCurrentTarget();
    if (auth.getCurrentUserId() !== requestUserRef.current || target.route !== "export" || target.exportItemId !== lease.selection.localItemId ||
        marketplaceRef.current !== lease.selection.marketplace) {
      coordinator.invalidate(lease);
      return false;
    }
    const latest = drafts.getCurrentItems().find(it => it.item_id === lease.selection.localItemId) ?? null;
    return coordinator.isCurrent(lease, exportSelectionFor(latest, marketplaceRef.current));
  };
  const visibleOutcome = requestUserRef.current === auth.userId && sameExportSelection(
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
    lease: ExportLease,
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
      isCurrent: () => isLeaseCurrent(lease),
      expectedUserId: requestUserRef.current,
    });
    if (!isLeaseCurrent(lease)) return;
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
    lease: ExportLease,
  ): Promise<void> => {
    if (!isLeaseCurrent(lease)) return;
    const showMockLimit = (used: number): void => {
      setQuotaWallInfo({ plan: "free", limit: MOCK_EXPORT_LIMIT, used, remaining: 0 });
      setShowLimitWall(true);
    };
    const usage = drafts.getMockExportUsage();
    if (!drafts.isPro) {
      if (usage?.status !== "ready") {
        setLiveFailure("Local demo usage is unavailable. No simulation was recorded.");
        return;
      }
      if (usage.used >= MOCK_EXPORT_LIMIT) {
        showMockLimit(usage.used);
        return;
      }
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

    await delay(300); // simulate producing a file
    if (!isLeaseCurrent(lease)) return;
    const recorded = await drafts.recordMockExport();
    if (!isLeaseCurrent(lease)) return;
    if (recorded === "limit") {
      showMockLimit(MOCK_EXPORT_LIMIT);
      return;
    }
    if (recorded !== "recorded") {
      setLiveFailure("Local demo usage could not be saved. No simulated success was recorded.");
      return;
    }
    const bytes = csvBytes(preview);
    track("export_delivered", {
      item_id: eventItemId(item),
      marketplace: market,
      row_count: 1,
      bytes,
      delivery_latency_ms: Date.now() - start,
    });

    setCopied(true);
  };

  const clearOutcome = (): void => {
    outcomeRef.current = null;
    setOutcomeFor(null);
    setCopied(false);
    setDelivered(null);
    setLiveFailure(null);
    setShowLimitWall(false);
    setQuotaWallInfo(null);
  };

  const handleExport = async (): Promise<void> => {
    // The provider-wide coordinator blocks two presses before render and
    // across navigation/remounts. Reject a handler from an obsolete render.
    if (!selectedItem || coordinator.busy() || marketplaceRef.current !== marketplace ||
        auth.getCurrentUserId() !== auth.userId) return;
    const target = nav.getCurrentTarget();
    if (target.route !== "export") return;
    const latest = selectExportDraft(drafts.getCurrentItems(), target.exportItemId);
    const selection = exportSelectionFor(selectedItem, marketplace);
    if (!latest || !selection || !sameExportSelection(selection, exportSelectionFor(latest, marketplace))) return;
    // Pin an unambiguous implicit choice before taking the lease; navigation
    // itself invalidates older leases on explicit selection change.
    nav.navigate("export", latest.item_id);
    const lease = coordinator.begin(selection);
    if (!lease) return;
    leaseRef.current = lease;
    clearOutcome();
    outcomeRef.current = selection;
    requestUserRef.current = auth.userId;
    setOutcomeFor(selection);
    try {
      if (hasApi) await handleLiveExport(latest, marketplace, lease);
      else await handleMockExport(latest, marketplace, lease);
    } catch {
      if (isLeaseCurrent(lease)) setLiveFailure("We couldn't complete the export. Check your item and try again.");
    } finally {
      if (leaseRef.current === lease) leaseRef.current = null;
      coordinator.finish(lease);
    }
  };

  const demoUsageReady = hasApi || drafts.isPro || drafts.mockExportUsage?.status === "ready";
  const canExport = !busy && selectedItem !== null && demoUsageReady;
  const missingRequestedItem = nav.exportItemId !== null && selectedItem === null;
  const chooseMarketplace = (id: MarketplaceId): void => {
    if (coordinator.busy()) return;
    marketplaceRef.current = id;
    setMarketplace(id);
    clearOutcome();
  };
  const chooseItem = (itemId: string): void => {
    if (coordinator.busy()) return;
    nav.navigate("export", itemId);
    clearOutcome();
  };

  return (
    <View style={styles.body}>
      <Text style={styles.h}>Export</Text>
      {!hasApi && <Text style={styles.note} accessibilityLiveRegion="polite">{drafts.isPro
        ? "Demo Pro session — unlimited simulation only. No paid subscription."
        : drafts.mockExportUsage?.status === "ready"
          ? `Local demo exports: ${drafts.mockExportUsage.used} of ${MOCK_EXPORT_LIMIT} used. Simulation only.`
          : drafts.mockExportUsage?.status === "loading"
            ? "Loading local demo usage…"
            : "Local demo usage unavailable. Simulated export is disabled until storage is available."}</Text>}
      {busy && <Text style={styles.note} accessibilityLiveRegion="polite">An export is finishing. Wait before starting another, even if you left and returned. A server request or OS share already started cannot be recalled.</Text>}

      {visibleOutcome && showLimitWall ? (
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
          <View style={styles.optionRow} accessibilityRole="radiogroup" accessibilityLabel="Marketplace">
            {MARKETPLACES.map((m) => (
              <Pressable
                key={m.id}
                style={({ pressed }) => [
                  styles.opt,
                  marketplace === m.id && styles.optSelected,
                  pressed && styles.pressed,
                ]}
                accessibilityRole="radio"
                accessibilityLabel={m.label}
                accessibilityState={{ checked: marketplace === m.id, disabled: busy }}
                aria-checked={marketplace === m.id}
                aria-disabled={busy}
                disabled={busy}
                {...(Platform.OS === "web" ? {
                  tabIndex: busy || marketplace !== m.id ? -1 : 0,
                  onKeyDown: (event: RadioKeyboardEvent) =>
                    radioKeyboard(event, coordinator.busy(), () => chooseMarketplace(m.id)),
                } : {})}
                onPress={() => chooseMarketplace(m.id)}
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
          <View style={styles.optionRow} accessibilityRole="radiogroup" accessibilityLabel="Item to export">
            {reviewable.map((it, idx) => (
              <Pressable
                key={it.item_id}
                style={({ pressed }) => [
                  styles.opt,
                  selectedItem?.item_id === it.item_id && styles.optSelected,
                  pressed && styles.pressed,
                ]}
                accessibilityRole="radio"
                accessibilityLabel={`Select item ${idx + 1}: ${it.attributes?.colors[0] ?? "unknown color"} ${it.attributes?.category ?? "garment"}`}
                accessibilityState={{ checked: selectedItem?.item_id === it.item_id, disabled: busy }}
                aria-checked={selectedItem?.item_id === it.item_id}
                aria-disabled={busy}
                disabled={busy}
                {...(Platform.OS === "web" ? {
                  tabIndex: busy || (selectedItem ? selectedItem.item_id !== it.item_id : idx !== 0) ? -1 : 0,
                  onKeyDown: (event: RadioKeyboardEvent) =>
                    radioKeyboard(event, coordinator.busy(), () => chooseItem(it.item_id)),
                } : {})}
                onPress={() => chooseItem(it.item_id)}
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
          {!selectedDelivered && <Text style={styles.note}>{hasApi
            ? "Illustrative local preview only. The server generates the live export; this is not a verified marketplace file."
            : "Demo preview only. Simulated export does not write or publish a file."}</Text>}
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

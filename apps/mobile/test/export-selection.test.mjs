/**
 * The item being reviewed must be the item the export picker selects. A stale
 * explicit target is an empty selection, never permission to export another
 * garment. Run the same pure navigation/selection logic used by the screens.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url);
const scratch = mkdtempSync(join(tmpdir(), "snaplist-export-selection-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

execFileSync(
  process.execPath,
  [
    nodeRequire.resolve("typescript/bin/tsc"),
    join("src", "navigation", "routeState.ts"),
    join("src", "lib", "exportSelection.ts"),
    "--outDir", scratch,
    "--rootDir", "src",
    "--module", "commonjs",
    "--target", "es2020",
    "--skipLibCheck",
    "--esModuleInterop",
    "--moduleResolution", "node",
  ],
  { cwd: mobileRoot, stdio: "pipe" },
);

const { navigateTo } = nodeRequire(join(scratch, "navigation", "routeState.js"));
const { selectExportDraft, exportSelectionFor, sameExportSelection } =
  nodeRequire(join(scratch, "lib", "exportSelection.js"));

const first = { item_id: "local-a", server_item_id: "server-a", status: "done" };
const second = { item_id: "local-b", server_item_id: "server-b", status: "done" };
const review = { route: "review", exportItemId: null };

test("export from reviewing the second item preserves its exact local ID", () => {
  const target = navigateTo(review, "export", second.item_id);
  assert.equal(target.route, "export");
  assert.equal(target.exportItemId, second.item_id);
  assert.equal(selectExportDraft([first, second], target.exportItemId), second);
  assert.equal(selectExportDraft([second, first], target.exportItemId), second);
});

test("direct Export tab only defaults to the sole unambiguous completed item", () => {
  const target = navigateTo(review, "export");
  assert.equal(target.exportItemId, null);
  assert.equal(selectExportDraft([first, second], target.exportItemId), null);
  assert.equal(selectExportDraft([first], target.exportItemId), first);
  assert.equal(selectExportDraft([first, { ...second, status: "running" }], null), first);
  assert.equal(selectExportDraft([], target.exportItemId), null);
});

test("missing, blocked or unready selected items never fall back to another draft", () => {
  assert.equal(selectExportDraft([first], second.item_id), null);
  assert.equal(selectExportDraft([first, { ...second, blocked_by_quota: true }], second.item_id), null);
  assert.equal(selectExportDraft([first, { ...second, status: "failed" }], second.item_id), null);
  assert.equal(selectExportDraft([first, { ...second, status: "running" }], second.item_id), null);
  assert.equal(selectExportDraft([first, second], second.server_item_id), null,
    "server IDs must not be treated as local navigation IDs");
});

test("explicit item picker choice persists on open Export tab and clears after leaving", () => {
  const selected = navigateTo(navigateTo(review, "export", first.item_id), "export", second.item_id);
  assert.equal(selected.exportItemId, second.item_id);
  assert.equal(navigateTo(selected, "export").exportItemId, second.item_id);
  assert.equal(navigateTo(selected, "capture").exportItemId, null);
  assert.equal(navigateTo(navigateTo(selected, "capture"), "export").exportItemId, null);
});

test("async result contract rejects another item, server rebind or marketplace", () => {
  const original = exportSelectionFor(first, "ebay");
  assert.equal(sameExportSelection(original, exportSelectionFor(first, "ebay")), true);
  assert.equal(sameExportSelection(original, exportSelectionFor(second, "ebay")), false);
  assert.equal(sameExportSelection(original, exportSelectionFor({ ...first, server_item_id: "server-new" }, "ebay")), false);
  assert.equal(sameExportSelection(original, exportSelectionFor(first, "vinted")), false);
  assert.equal(sameExportSelection(original, exportSelectionFor(null, "ebay")), false);
  assert.equal(sameExportSelection(null, null), false);
});

test("screen wiring carries local reviewed ID and fences the result on the selected draft", () => {
  const reviewSource = readFileSync(join(mobileRoot, "src", "screens", "Review.tsx"), "utf8");
  const exportSource = readFileSync(join(mobileRoot, "src", "screens", "Export.tsx"), "utf8");
  assert.match(reviewSource, /nav\.navigate\("export", item\.item_id\)/);
  assert.match(exportSource, /selectExportDraft\(reviewable, nav\.exportItemId\)/);
  assert.match(exportSource, /sameExportSelection\(/);
  assert.match(exportSource, /selectedDelivered\?\.csv \?\? previewCsv/);
  assert.match(exportSource, /const serverItemId = item\.server_item_id/);
  assert.match(exportSource, /exportInFlight\.current/);
  assert.doesNotMatch(exportSource, /\?\? reviewable\[0\]/);
});

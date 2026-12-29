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
    join("src", "lib", "exportRequest.ts"),
    join("src", "lib", "exportFlow.ts"),
    "--outDir", scratch,
    "--rootDir", "src",
    "--module", "commonjs",
    "--target", "es2020",
    "--skipLibCheck",
    "--strict",
    "--esModuleInterop",
    "--moduleResolution", "node",
  ],
  { cwd: mobileRoot, stdio: "pipe" },
);

const { navigateTo } = nodeRequire(join(scratch, "navigation", "routeState.js"));
const { selectExportDraft, exportSelectionFor, sameExportSelection } =
  nodeRequire(join(scratch, "lib", "exportSelection.js"));

const { createExportRequestCoordinator } = nodeRequire(join(scratch, "lib", "exportRequest.js"));
const { runLiveExport } = nodeRequire(join(scratch, "lib", "exportFlow.js"));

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
  assert.match(exportSource, /coordinator\.busy\(\)/);
  assert.match(exportSource, /subscribeItemChanges\(/);
  assert.match(exportSource, /isCurrent: \(\) => isLeaseCurrent\(lease\)/);
  assert.match(exportSource, /expectedUserId: requestUserRef\.current/);
  const apiSource = readFileSync(join(mobileRoot, "src", "lib", "api.ts"), "utf8");
  assert.match(apiSource, /getExportAuth: \(\) => captureExportAuth/);
  const navSource = readFileSync(join(mobileRoot, "src", "navigation", "NavContext.tsx"), "utf8");
  assert.match(navSource, /useState\(createExportRequestCoordinator\)/);
  assert.match(navSource, /exportRequests\.invalidate\(\)/);
  assert.doesNotMatch(exportSource, /\?\? reviewable\[0\]/);
});

test("completed quota outcome is hidden when the same Export screen selects another intent", () => {
  const coordinator = createExportRequestCoordinator();
  const oldTarget = navigateTo(review, "export", first.item_id);
  const oldOutcome = exportSelectionFor(selectExportDraft([first, second], oldTarget.exportItemId), "ebay");
  const lease = coordinator.begin(oldOutcome);
  assert.ok(lease);
  assert.equal(coordinator.isCurrent(lease, oldOutcome), true);
  coordinator.finish(lease); // a current request may already have shown its quota wall
  assert.equal(coordinator.busy(), false);

  // Programmatic same-route navigation need not run the item picker's
  // clearOutcome handler. Its new intent must still hide the previous wall.
  const newTarget = navigateTo(oldTarget, "export", second.item_id);
  const newOutcome = exportSelectionFor(selectExportDraft([first, second], newTarget.exportItemId), "ebay");
  assert.equal(sameExportSelection(oldOutcome, newOutcome), false);
  assert.equal(sameExportSelection(oldOutcome, oldOutcome), true);
  const exportSource = readFileSync(join(mobileRoot, "src", "screens", "Export.tsx"), "utf8");
  assert.match(exportSource, /\{visibleOutcome && showLimitWall \? \(/);
  assert.doesNotMatch(exportSource, /\{showLimitWall \? \(/);
});

test("same local/server ID does not match changed attributes, photo, asset or readiness", () => {
  const a = { ...first, attributes: { brand: "A" }, photo_sha256: "a", on_model_urls: ["asset-a"] };
  const snapshot = exportSelectionFor(a, "ebay");
  for (const changed of [
    { ...a, attributes: { brand: "B" } },
    { ...a, photo_sha256: "b" },
    { ...a, on_model_urls: ["asset-b"] },
    { ...a, server_job_id: "job-new" },
    { ...a, status: "running" },
    { ...a, blocked_by_quota: true },
  ]) assert.equal(sameExportSelection(snapshot, exportSelectionFor(changed, "ebay")), false);
  assert.equal(sameExportSelection(snapshot, exportSelectionFor({ ...a }, "ebay")), true);
});

test("global single-flight lease persists across navigation until the old promise drains", () => {
  const coordinator = createExportRequestCoordinator();
  const a = exportSelectionFor(first, "ebay");
  const b = exportSelectionFor(second, "vinted");
  const busyStates = [];
  const unsubscribe = coordinator.subscribe(() => busyStates.push(coordinator.busy()));
  const old = coordinator.begin(a);
  assert.ok(old);
  assert.equal(coordinator.begin(a), null); // rapid duplicate press
  coordinator.invalidate(); // synchronous route departure
  assert.equal(coordinator.isCurrent(old, a), false); // re-entry does not revive
  assert.equal(coordinator.begin(b), null); // new mount must wait even if selection is different
  coordinator.finish(old);
  const next = coordinator.begin(b);
  assert.ok(next);
  coordinator.finish(old); // obsolete cleanup cannot unlock the new lease
  assert.equal(coordinator.busy(), true);
  assert.equal(coordinator.isCurrent(next, b), true);
  coordinator.finish(next);
  unsubscribe();
  assert.deepEqual(busyStates, [true, false, true, false]);
});

test("a changed then restored garment cannot revive an invalidated request", () => {
  const coordinator = createExportRequestCoordinator();
  const a = exportSelectionFor(first, "ebay");
  const lease = coordinator.begin(a);
  assert.equal(coordinator.isCurrent(lease, exportSelectionFor({ ...first, attributes: { brand: "changed" } }, "ebay")), false);
  assert.equal(coordinator.isCurrent(lease, a), false);
  assert.equal(coordinator.busy(), true);
  coordinator.finish(lease);
  assert.equal(coordinator.busy(), false);
});

test("abandoned export retains lock across re-entry and never delivers old response", async () => {
  const coordinator = createExportRequestCoordinator();
  let current = exportSelectionFor(first, "ebay");
  const lease = coordinator.begin(current);
  let resolveOld;
  const pending = new Promise(resolve => { resolveOld = resolve; });
  const events = [];
  const handedOver = [];
  const running = runLiveExport({
    client: { createExport: () => pending },
    itemId: first.server_item_id,
    marketplace: "ebay",
    sink: { clicked: () => events.push("clicked"), delivered: () => events.push("delivered") },
    delivery: { deliver: async input => { handedOver.push(input); return { status: "delivered" }; } },
    isCurrent: () => coordinator.isCurrent(lease, current),
  }).finally(() => coordinator.finish(lease));
  // Leaving and entering a different export screen while the network waits.
  coordinator.invalidate();
  current = exportSelectionFor(second, "vinted");
  assert.equal(coordinator.begin(current), null);
  resolveOld({ csv: "old garment", exported: [{ item_id:first.server_item_id, row_index:0 }], refused: [] });
  const result = await running;
  assert.equal(result.ok,false);
  assert.equal(handedOver.length,0);
  assert.deepEqual(events,["clicked"]);
  assert.equal(coordinator.busy(),false);
  const next = coordinator.begin(current);
  assert.ok(next);
  assert.equal(coordinator.isCurrent(next,current),true);
  coordinator.finish(next);
});

test("navigation invalidation during deferred credential lookup blocks the actual export fetch", async () => {
  const { createApiClient } = nodeRequire(join(scratch, "lib", "apiCore.js"));
  const coordinator = createExportRequestCoordinator();
  let target = navigateTo(review, "export", first.item_id);
  let selected = exportSelectionFor(selectExportDraft([first, second], target.exportItemId), "ebay");
  const lease = coordinator.begin(selected);
  let resolveAuth;
  let authStarted;
  const enteredAuth = new Promise(resolve => { authStarted = resolve; });
  const credentials = new Promise(resolve => { resolveAuth = resolve; });
  let fetchCalls = 0;
  const client = createApiClient({
    baseUrl: "https://example.invalid/",
    getAuth: () => { authStarted(); return credentials; },
    fetchImpl: async () => { fetchCalls++; throw new Error("No request should dispatch"); },
  });
  const events = [];
  const deliveries = [];
  const running = runLiveExport({
    client, itemId: first.server_item_id, marketplace: "ebay", expectedUserId: "synthetic-user",
    sink: { clicked: () => events.push("clicked"), delivered: () => events.push("delivered") },
    delivery: { deliver: async input => { deliveries.push(input); return { status: "delivered" }; } },
    isCurrent: () => coordinator.isCurrent(lease, selected),
  }).finally(() => coordinator.finish(lease));
  await enteredAuth;
  target = navigateTo(target, "review");
  coordinator.invalidate(); // mirrors synchronous NavProvider departure
  target = navigateTo(target, "export", second.item_id);
  selected = exportSelectionFor(selectExportDraft([first, second], target.exportItemId), "ebay");
  assert.equal(coordinator.begin(selected), null);
  resolveAuth({ accessToken: "synthetic-token", userId: "synthetic-user" });
  const result = await running;
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.fileProduced, undefined);
  assert.equal(fetchCalls, 0);
  assert.deepEqual(deliveries, []);
  assert.deepEqual(events, ["clicked"]);
  assert.equal(coordinator.busy(), false);
});

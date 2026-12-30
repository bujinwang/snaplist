/** Local wardrobe history tests; no clock, IO, user identity, or inferred cost. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const scratch = mkdtempSync(join(tmpdir(), "snaplist-wear-insights-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "src/style/types.ts", "src/style/wearInsights.ts",
  "--rootDir", "src", "--outDir", scratch, "--module", "commonjs", "--target", "es2020",
  "--strict", "--noUncheckedIndexedAccess", "--skipLibCheck", "--moduleResolution", "node"],
{ cwd: mobileRoot, stdio: "pipe" });
const { recordWear, summarizeWear, MAX_WEAR_DAYS, MAX_ITEMS_PER_WEAR_DAY, MAX_INSIGHT_WARDROBE_ITEMS } =
  require(join(scratch, "style", "wearInsights.js"));
const fixture = (id, category, extra = {}) => ({ id, name: id, category, color: "navy", warmth: 1, styles: [], occasions: [], available: true, ...extra });
const wardrobe = [fixture("top", "top", { name: "Original shirt" }), fixture("pants", "bottom"), fixture("shoes", "shoes"), fixture("coat", "outerwear", { available: false })];
const range = { fromDay: "2026-12-01", toDay: "2026-12-31" };
const requireRecord = (result) => { assert.equal(result.ok, true, result.reason); return result.history; };
const logged = (...entries) => entries.reduce((history, [day, ids]) => requireRecord(recordWear(wardrobe, history, day, ids)), []);
const summary = (history, costs) => summarizeWear(wardrobe, history, range, costs);
const row = (insight, id) => insight.items.find((item) => item.itemId === id);

function rejected(wardrobeValue, history, day, ids) {
  const before = structuredClone(history);
  const result = recordWear(wardrobeValue, history, day, ids);
  assert.equal(result.ok, false);
  assert.strictEqual(result.history, history, "failure must retain original state");
  assert.deepEqual(history, before);
  return result;
}

test("explicit day records chosen available owned IDs, including a partial set, with exact labels", () => {
  const original = structuredClone(wardrobe);
  const history = [];
  const result = recordWear(wardrobe, history, "2026-12-29", ["top", "shoes"]);
  assert.equal(result.ok, true);
  assert.deepEqual(history, []);
  assert.deepEqual(wardrobe, original);
  assert.deepEqual(result.history, [{ day: "2026-12-29", items: [
    { itemId: "top", name: "Original shirt", color: "navy", category: "top" },
    { itemId: "shoes", name: "shoes", color: "navy", category: "shoes" },
  ] }]);
  assert.notEqual(result.history[0].items[0], wardrobe[0]);
});

test("strict Gregorian day validation rejects impossible, ambiguous, newline and malformed dates; leap days work", () => {
  for (const invalid of [undefined, null, 20261229, "2026-2-01", "2026-02-29", "2026-04-31", "2026-00-01", "2026-13-01", "2026-12-00", "0000-01-01", "1900-02-29", "2026-12-29\n", "2026-12-29T00:00:00Z"]) {
    rejected(wardrobe, [], invalid, ["top"]);
  }
  for (const valid of ["0001-01-01", "2000-02-29", "2024-02-29", "2026-12-31", "9999-12-31"]) {
    assert.equal(recordWear(wardrobe, [], valid, ["top"]).ok, true);
  }
});

test("duplicate daily entry is rejected rather than silently overwriting or double-counting", () => {
  const history = logged(["2026-12-29", ["top"]]);
  assert.match(rejected(wardrobe, history, "2026-12-29", ["pants"]).reason, /already exists/);
  assert.equal(summary(history).loggedDays, 1);
  assert.equal(summary(history).totalRecordedItemWears, 1);
});

test("foreign, unavailable, duplicate, sparse, coerced or malformed selected IDs fail atomically", () => {
  const history = logged(["2026-12-28", ["top"]]);
  const sparse = new Array(2); sparse[0] = "top";
  for (const ids of [["top", "foreign"], ["top", "coat"], ["top", "top"], [" top "], ["top", 1], [["top"]], [], sparse, null]) {
    rejected(wardrobe, history, "2026-12-29", ids);
  }
  const ambiguous = [...wardrobe, fixture("top", "top", { available: false })];
  rejected(ambiguous, history, "2026-12-29", ["top"]);
  rejected([...wardrobe, fixture("invalid", "top", { available: "true" })], history, "2026-12-29", ["top"]);
  const malformedTags = new Array(2); malformedTags[1] = "casual";
  rejected([...wardrobe, fixture("invalid", "top", { styles: malformedTags })], history, "2026-12-29", ["top"]);
});

test("logging new day is sorted and preserves historical labels even after rename/archive/delete", () => {
  const history = logged(["2026-12-29", ["top", "shoes"]]);
  const changed = [fixture("top", "top", { name: "Renamed shirt", color: "red", available: false }), fixture("pants", "bottom")];
  const next = requireRecord(recordWear(changed, history, "2026-12-01", ["pants"]));
  assert.deepEqual(next.map((entry) => entry.day), ["2026-12-01", "2026-12-29"]);
  assert.equal(next[1].items[0].name, "Original shirt");
  assert.equal(next[1].items[0].color, "navy");
  assert.equal(next[1].items[1].itemId, "shoes");
  assert.notEqual(next[1], history[0]);
  assert.notEqual(next[1].items[0], history[0].items[0]);
  const insight = summarizeWear(changed, next, range);
  assert.equal(row(insight, "top").name, "Renamed shirt");
  assert.equal(row(insight, "top").currentlyAvailable, false);
  assert.equal(row(insight, "top").recordedWears, 1);
  assert.equal(row(insight, "shoes").currentlyOwned, false);
  assert.equal(row(insight, "shoes").currentlyAvailable, null);
  assert.equal(row(insight, "shoes").name, "shoes");
});

test("frequency and last recorded day are based solely on inclusive manually chosen range", () => {
  const history = logged(["2026-12-31", ["top", "shoes"]], ["2026-11-30", ["top", "pants"]],
    ["2026-12-01", ["top"]], ["2027-01-01", ["pants"]], ["2026-12-15", ["shoes"]]);
  const insight = summary(history);
  assert.equal(insight.loggedDays, 3);
  assert.equal(insight.totalRecordedItemWears, 4);
  assert.equal(row(insight, "top").recordedWears, 2);
  assert.equal(row(insight, "top").lastRecordedDay, "2026-12-31");
  assert.equal(row(insight, "pants").recordedWears, 0);
  assert.equal(row(insight, "pants").lastRecordedDay, null);
  assert.deepEqual(insight.unloggedCurrentItemIds, ["coat", "pants"]);
  assert.deepEqual(insight.range, range);
  assert.deepEqual(summary([...history].reverse()), insight);
  assert.deepEqual(summarizeWear([...wardrobe].reverse(), history, range), insight);
});

test("empty or disjoint history means zero recorded wears only and current rows survive", () => {
  const history = logged(["2026-11-30", ["top"]]);
  const insight = summary(history);
  assert.equal(insight.loggedDays, 0);
  assert.equal(insight.totalRecordedItemWears, 0);
  assert.deepEqual(insight.unloggedCurrentItemIds, ["coat", "pants", "shoes", "top"]);
  assert.ok(insight.items.every((item) => item.currentlyOwned && item.recordedWears === 0 && item.costPerRecordedWearCad === null));
  assert.deepEqual(summary([]), insight);
});

test("cost-per-recorded-wear is range-specific, explicit CAD only, rounded to cents and zero acceptable", () => {
  const history = logged(["2026-12-01", ["top", "shoes"]], ["2026-12-02", ["top", "shoes"]], ["2026-12-03", ["top"]], ["2026-11-30", ["top"]]);
  const insight = summary(history, [{ itemId: "top", costCad: 0.29 }, { itemId: "shoes", costCad: 0 }, { itemId: "pants", costCad: 50 }, { itemId: "foreign", costCad: 100 }]);
  assert.equal(row(insight, "top").costPerRecordedWearCad, 0.1);
  assert.equal(row(insight, "shoes").costPerRecordedWearCad, 0);
  assert.equal(row(insight, "pants").costPerRecordedWearCad, null, "zero recorded wears is not a denominator");
  assert.equal(row(insight, "foreign"), undefined);
  for (const invalid of [undefined, null, -1, Infinity, NaN, "100", 0.299, 1e30]) {
    assert.equal(row(summary(history, [{ itemId: "top", costCad: invalid }]), "top").costPerRecordedWearCad, null);
  }
  assert.equal(row(summary(history, [{ itemId: "top", costCad: 6 }, { itemId: "top", costCad: 12 }]), "top").costPerRecordedWearCad, null);
  assert.equal(row(summary(history, [{ itemId: "top", costCad: 6 }, { itemId: "top", costCad: null }, { itemId: "top", costCad: 12 }]), "top").costPerRecordedWearCad, null);
  const sparse = new Array(2); sparse[1] = { itemId: "top", costCad: 10 };
  assert.equal(row(summary(history, sparse), "top").costPerRecordedWearCad, null);
});

test("history-only item uses latest applicable archived snapshot, never claims still available", () => {
  const old = requireRecord(recordWear([fixture("removed", "bag", { name: "Old bag" })], [], "2026-12-01", ["removed"]));
  const next = requireRecord(recordWear([fixture("removed", "bag", { name: "Updated bag" })], old, "2026-12-02", ["removed"]));
  const insight = summarizeWear([], next, range, [{ itemId: "removed", costCad: 12 }]);
  assert.equal(row(insight, "removed").name, "Updated bag");
  assert.equal(row(insight, "removed").recordedWears, 2);
  assert.equal(row(insight, "removed").currentlyOwned, false);
  assert.equal(row(insight, "removed").currentlyAvailable, null);
  assert.equal(row(insight, "removed").costPerRecordedWearCad, 6);
  const narrower = summarizeWear([], next, { fromDay: "2026-12-01", toDay: "2026-12-01" });
  assert.equal(row(narrower, "removed").name, "Old bag");
  assert.equal(row(narrower, "removed").recordedWears, 1);
});

test("malformed history and range fail closed, never masquerade as no-use data", () => {
  const entry = logged(["2026-12-29", ["top"]])[0];
  const sparse = new Array(2); sparse[1] = entry;
  for (const history of [null, [entry, entry], [null], [{ ...entry, day: "2026-11-31" }], [{ ...entry, items: [] }], [{ ...entry, items: [entry.items[0], entry.items[0]] }], [{ ...entry, items: [{ ...entry.items[0], category: "unknown" }] }], sparse]) {
    assert.equal(summary(history), null);
    rejected(wardrobe, history, "2026-12-30", ["top"]);
  }
  for (const invalid of [null, { fromDay: "2026-01-01", toDay: "2026-02-29" }, { fromDay: "2026-12-02", toDay: "2026-12-01" }, { fromDay: "2026-12-01\n", toDay: "2026-12-31" }]) {
    assert.equal(summarizeWear(wardrobe, [], invalid), null);
  }
  assert.equal(summarizeWear([...wardrobe, wardrobe[0]], [], range), null);
});

test("caps fail without silent truncation or eviction of customer history", () => {
  const tooManyItems = Array.from({ length: MAX_ITEMS_PER_WEAR_DAY + 1 }, (_, i) => fixture(`item-${i}`, "top"));
  rejected(tooManyItems, [], "2026-12-29", tooManyItems.map(({ id }) => id));
  const full = Array.from({ length: MAX_WEAR_DAYS }, (_, i) => ({
    day: new Date(Date.UTC(2000, 0, i + 1)).toISOString().slice(0, 10),
    items: [{ itemId: "top", name: "Original shirt", category: "top", color: "navy" }],
  }));
  assert.match(rejected(wardrobe, full, "2030-01-01", ["top"]).reason, /limit is reached/);
  assert.equal(summary(full).loggedDays, 0);
  assert.equal(summary([...full, { ...full[0], day: "2030-01-01" }]), null);
  const oversized = Array.from({ length: MAX_INSIGHT_WARDROBE_ITEMS + 1 }, (_, i) => fixture(`id-${i}`, "top"));
  assert.equal(summarizeWear(oversized, [], range), null);
});

test("exact integer-cent division near the safe integer boundary cannot round up incorrectly", () => {
  const eleven = logged(...Array.from({ length: 11 }, (_, i) => [`2026-12-${String(i + 1).padStart(2, "0")}`, ["top"]]));
  const costCad = 90071992547409.89;
  // Exact 9007199254740989 cents / 11 = 818836295885544 + 5/11 cents;
  // floating division can round the quotient to x.5 prematurely and select x+1.
  assert.equal(row(summary(eleven, [{ itemId: "top", costCad }]), "top").costPerRecordedWearCad, 8188362958855.44);
  const two = logged(["2026-12-01", ["top"]], ["2026-12-02", ["top"]]);
  const three = logged(["2026-12-01", ["top"]], ["2026-12-02", ["top"]], ["2026-12-03", ["top"]]);
  assert.equal(row(summary(two, [{ itemId: "top", costCad: 0.01 }]), "top").costPerRecordedWearCad, 0.01, "half cent rounds up");
  assert.equal(row(summary(three, [{ itemId: "top", costCad: 0.01 }]), "top").costPerRecordedWearCad, 0, "less than half cent rounds down");
});

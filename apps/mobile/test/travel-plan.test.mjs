/** Exercise the exact pure local travel planning functions. */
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
const scratch = mkdtempSync(join(tmpdir(), "snaplist-travel-plan-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
execFileSync(process.execPath, [
  require.resolve("typescript/bin/tsc"), "src/style/travelPlan.ts",
  "--rootDir", "src", "--outDir", scratch, "--module", "commonjs", "--target", "es2020",
  "--strict", "--noUncheckedIndexedAccess", "--skipLibCheck", "--moduleResolution", "node",
], { cwd: mobileRoot, stdio: "pipe" });
const { planTravelOutfits } = require(join(scratch, "style", "travelPlan.js"));
const { recommendOutfits } = require(join(scratch, "style", "engine.js"));


const profile = { preferredColors: ["navy"], preferredStyles: [], avoidColors: ["orange"], traditions: [], favoriteCreators: [], budgetCad: 0 };
const mild = { occasion: "work", activity: "office", temperatureC: 20, precipitation: "none", dressCode: "business" };
const rain = { ...mild, temperatureC: 8, precipitation: "rain" };
const snow = { ...rain, temperatureC: -5, precipitation: "snow" };
const item = (id, category, extra = {}) => ({ id, category, name: id, color: "gray", warmth: 1, styles: ["business"], occasions: ["work", "office"], available: true, ...extra });
const basic = [item("top", "top"), item("pants", "bottom"), item("shoes", "shoes")];
const warm = [
  item("warm-top", "top", { warmth: 2 }),
  item("warm-pants", "bottom", { warmth: 2 }),
  item("coat", "outerwear", { warmth: 3, styles: ["business", "waterproof"] }),
  item("boots", "shoes", { warmth: 2, styles: ["business", "waterproof"] }),
];
const event = (id, day, context = mild) => ({ id, day, context });
const plan = (wardrobe, events, allowRewear = true) => planTravelOutfits(wardrobe, profile, events, { allowRewear });

test("capsule covers multiple days with reusable owned items and unique packing categories", () => {
  const events = [event("second", "2028-03-01"), event("first", "2028-02-29")];
  const before = structuredClone({ wardrobe: basic, events });
  const actual = plan(basic, events);
  assert.ok(actual.ok);
  assert.deepEqual(actual.events.map((entry) => entry.eventId), ["first", "second"]);
  assert.ok(actual.events.every((entry) => entry.outfit));
  assert.equal(actual.packing.length, 3);
  assert.deepEqual(actual.packing.map((entry) => entry.category), ["bottom", "shoes", "top"]);
  assert.deepEqual(actual.events[0].outfit, actual.events[1].outfit);
  assert.deepEqual({ wardrobe: basic, events }, before);
  assert.deepEqual(plan([...basic].reverse(), [...events].reverse()), actual);
});

test("capsule selects fewer packed items than separate top-ranked looks when a shared candidate exists", () => {
  const wardrobe = [...basic, item("a-top", "top", { occasions: ["work", "office", "dinner"] }), item("z-top", "top", { occasions: ["hike"] })];
  const events = [event("office", "2027-01-01"), event("walk", "2027-01-02", { ...mild, occasion: "hike", activity: "hike" })];
  const separate = new Set(events.flatMap((entry) => recommendOutfits(wardrobe, profile, entry.context)[0].itemIds));
  const actual = plan(wardrobe, events);
  assert.ok(actual.ok);
  assert.ok(actual.events.every((entry) => entry.outfit));
  assert.ok(actual.packing.length < separate.size);
});

test("entered cold snow and mild events retain exact engine hard constraints", () => {
  const wardrobe = [...basic, ...warm, item("unavailable", "dress", { available: false }), item("avoid", "dress", { color: "orange" })];
  const events = [event("mild", "2027-01-01"), event("snow", "2027-01-02", snow), event("rain", "2027-01-03", rain)];
  const actual = plan(wardrobe, events);
  assert.ok(actual.ok);
  for (const entry of actual.events) {
    assert.ok(entry.outfit);
    assert.ok(recommendOutfits(wardrobe, profile, events.find((x) => x.id === entry.eventId).context).some((look) => look.id === entry.outfit.id));
  }
  const packed = new Set(actual.packing.map((entry) => entry.itemId));
  for (const id of ["warm-top", "warm-pants", "coat", "boots"]) assert.ok(packed.has(id));
  assert.ok(!packed.has("unavailable") && !packed.has("avoid"));
  assert.equal(packed.size, actual.packing.length);
});

test("strict no-rewear rejects reuse across same-day events and produces explicit uncovered event", () => {
  const actual = plan(basic, [event("b", "2027-01-01"), event("a", "2027-01-01")], false);
  assert.ok(actual.ok);
  assert.equal(actual.events.filter((entry) => entry.outfit).length, 1);
  assert.match(actual.events.find((entry) => !entry.outfit).reason, /no-rewear capsule/);
  assert.equal(actual.packing.length, 3);
});

test("strict no-rewear re-ranks remaining owned items, even beyond original top three", () => {
  const wardrobe = [...basic, ...basic.map((x) => ({ ...x, id: x.id + "-2" }))];
  const actual = plan(wardrobe, [event("a", "2027-01-01"), event("b", "2027-01-02")], false);
  assert.ok(actual.ok);
  assert.ok(actual.events.every((entry) => entry.outfit));
  const used = actual.events.flatMap((entry) => entry.outfit.itemIds);
  assert.equal(new Set(used).size, used.length);
  assert.equal(actual.packing.length, used.length);
});

test("skip early event when saving limited garments covers more later events", () => {
  const wardrobe = [...basic, item("formal-dress", "dress", { styles: ["formal"] }), item("formal-shoe", "shoes", { styles: ["formal"] })];
  const events = [event("a", "2027-01-01", { ...mild, dressCode: "" }), event("b", "2027-01-02"), event("c", "2027-01-03", { ...mild, dressCode: "formal" })];
  const actual = plan(wardrobe, events, false);
  assert.ok(actual.ok);
  assert.equal(actual.events.filter((entry) => entry.outfit).length, 2);
});

test("unsupported or missing forecast conditions and no-match events are not invented", () => {
  const actual = plan(basic, [event("cold", "2027-01-01", { ...mild, temperatureC: -30 }), event("wet", "2027-01-02", rain), event("missing", "2027-01-03", null), event("mild", "2027-01-04")]);
  assert.ok(actual.ok);
  assert.match(actual.events[0].reason, /Unsupported/);
  assert.match(actual.events[1].reason, /No complete matching/);
  assert.match(actual.events[2].reason, /Unsupported/);
  assert.ok(actual.events[3].outfit);
  assert.equal(actual.packing.length, 3);
  assert.ok(!actual.events.slice(0, 3).some((x) => x.outfit));
});

test("ambiguous IDs discarded even when one is marked unavailable", () => {
  const actual = plan([...basic, { ...basic[0], available: false }], [event("a", "2027-01-01")]);
  assert.ok(actual.ok);
  assert.equal(actual.events[0].outfit, null);
  assert.deepEqual(actual.packing, []);
});

test("validates actual Gregorian dates, identity uniqueness, bounds and explicit reuse choice", () => {
  for (const day of ["2027-02-29", "1900-02-29", "2027-04-31", "0000-01-01", "2027-1-01", "2027-01-01\n", "2027-13-01", "2027-00-01"]) {
    assert.equal(plan(basic, [event("a", day)]).ok, false);
  }
  assert.ok(plan(basic, [event("a", "2000-02-29")]).ok);
  assert.equal(plan(basic, [event("same", "2027-01-01"), event("same", "2027-01-02")]).ok, false);
  assert.equal(plan(basic, [event(" a", "2027-01-01")]).ok, false);
  assert.equal(plan(basic, Array(1)).ok, false);
  assert.equal(plan(basic, []).ok, false);
  assert.equal(plan(basic, Array.from({ length: 32 }, (_, n) => event(String(n), "2027-01-01"))).ok, false);
  assert.equal(plan(Array(5001), [event("a", "2027-01-01")]).ok, false);
  assert.equal(planTravelOutfits(basic, profile, [event("a", "2027-01-01")], {}).ok, false);
});

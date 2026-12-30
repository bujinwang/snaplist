/** Exercise the exact pure local AI ranking boundary. */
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
const scratch = mkdtempSync(join(tmpdir(), "snaplist-ai-style-boundary-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
execFileSync(process.execPath, [
  require.resolve("typescript/bin/tsc"), "src/style/aiStyleBoundary.ts",
  "--rootDir", "src", "--outDir", scratch, "--module", "commonjs", "--target", "es2020",
  "--strict", "--noUncheckedIndexedAccess", "--skipLibCheck", "--moduleResolution", "node",
], { cwd: mobileRoot, stdio: "pipe" });
const { prepareStyleRanking } = require(join(scratch, "style", "aiStyleBoundary.js"));
const { recommendOutfits } = require(join(scratch, "style", "engine.js"));


const profile = {
  preferredColors: ["NAVY", "cream", "private-color-person@example.invalid"],
  preferredStyles: ["Classic", "layered", "creator:Private Muse"],
  avoidColors: ["orange"], traditions: ["Private tradition"], favoriteCreators: ["Private Muse"], budgetCad: 42,
};
const context = { occasion: "Private wedding", activity: "Private event", dressCode: "business", temperatureC: 20, precipitation: "none" };
function item(id, category, extra = {}) {
  return { id, name: "Private garment " + id, category, color: "cream", warmth: 1, styles: ["classic", "business"], occasions: ["Private wedding"], available: true, ...extra };
}
const wardrobe = [
  item("private-top", "top"),
  item("private-pants", "bottom", { color: "navy" }),
  item("private-shoes", "shoes"),
  item("private-top-2", "top", { color: "black", styles: ["business", "layered"] }),
  item("private-top-3", "top", { color: "brown", styles: ["business"] }),
  item("private-bad", "top", { color: "orange", styles: ["business", "classic"] }),
  item("private-in-laundry", "top", { available: false }),
];
const input = () => structuredClone({ wardrobe, profile, context, generation: 7, allowModelRanking: true });
const engine = (state) => recommendOutfits(state.wardrobe, state.profile, state.context);
const choose = (prepared, ...indices) => ({ candidateIds: indices.map((i) => prepared.request.candidates[i].candidateId) });
function fallback(prepared, current, response, reason) {
  const result = prepared.resolve(current, response);
  assert.equal(result.source, "deterministic");
  assert.equal(result.reason, reason);
  assert.deepEqual(result.looks, engine(current));
}

test("payload contains only generation-scoped slots and explicitly selected fixed-vocabulary overlaps", () => {
  const state = input(), before = structuredClone(state), prepared = prepareStyleRanking(state);
  assert.deepEqual(prepared.offlineLooks, engine(state));
  assert.equal(prepared.request.candidates.length, 3);
  assert.deepEqual(Object.keys(prepared.request), ["candidates"]);
  prepared.request.candidates.forEach((c, i) => {
    assert.deepEqual(Object.keys(c), ["candidateId", "matchedColors", "matchedStyles"]);
    assert.equal(c.candidateId, "g7-look-" + (i + 1));
    assert.ok(c.matchedColors.every((x) => ["navy", "cream"].includes(x)));
    assert.ok(c.matchedStyles.every((x) => ["classic", "layered"].includes(x)));
    const look = prepared.offlineLooks[i];
    assert.ok(c.matchedColors.every((color) => state.wardrobe.some((item) => look.itemIds.includes(item.id) && item.color === color)));
  });
  const serialized = JSON.stringify(prepared.request);
  assert.doesNotMatch(serialized, /Private|private|wedding|business|temperature|tradition|creator|budget|itemIds|reason|score|event/i);
  assert.deepEqual(state, before);
});

test("select subset in exact order, cannot invent item IDs or generated facts", () => {
  const state = input(), prepared = prepareStyleRanking(state);
  const actual = prepared.resolve(state, choose(prepared, 2, 0));
  assert.deepEqual(actual, {
    source: "validated_order", reason: "candidate_order_only",
    looks: [prepared.offlineLooks[2], prepared.offlineLooks[0]],
  });
  assert.ok(actual.looks.every((look) => look.itemIds.every((id) => state.wardrobe.some((i) => i.id === id && i.available && i.color !== "orange"))));
});

test("disabled opt-in suppresses payload and re-enabling does not validate an old disabled request", () => {
  const current = input(), disabled = { ...current, allowModelRanking: false };
  const prepared = prepareStyleRanking(disabled);
  assert.equal(prepared.request, null);
  fallback(prepared, disabled, { candidateIds: ["g7-look-1"] }, "disabled");
  fallback(prepared, current, { candidateIds: ["g7-look-1"] }, "disabled");
});

test("consent revocation after preparation ignores otherwise valid response", () => {
  const state = input(), prepared = prepareStyleRanking(state);
  fallback(prepared, { ...state, allowModelRanking: false }, choose(prepared, 0), "disabled");
});

test("fresh generation and exact snapshot change fence, including same outfit metadata changes", () => {
  const state = input(), prepared = prepareStyleRanking(state), response = choose(prepared, 0);
  for (const mutate of [
    (s) => { s.generation++; },
    (s) => { s.profile.favoriteCreators.push("another private label"); },
    (s) => { s.context.temperatureC++; },
    (s) => { s.wardrobe[0].name = "renamed"; },
    (s) => { s.wardrobe[0].available = false; },
    (s) => { s.wardrobe[0].styles.push("layered"); },
    (s) => { s.profile.avoidColors.push("cream"); },
    (s) => { s.context.precipitation = "rain"; },
  ]) {
    const current = input();
    mutate(current);
    fallback(prepared, current, response, "stale");
  }
  const next = { ...state, generation: 8 };
  fallback(prepareStyleRanking(next), next, response, "invalid_response");
});

test("request or exposed offline-look mutations cannot change private validation or trusted result", () => {
  const state = input(), prepared = prepareStyleRanking(state);
  const valid = choose(prepared, 0);
  prepared.request.candidates[0].candidateId = "invented";
  prepared.offlineLooks[0].itemIds.push("invented-item");
  prepared.offlineLooks[0].reason = "invented reason";
  fallback(prepared, state, { candidateIds: ["invented"] }, "invalid_response");
  assert.deepEqual(prepared.resolve(state, valid).looks, [engine(state)[0]]);
});

test("malformed responses fail closed to original rules, including duplicate/unknown IDs, scores and prose", () => {
  const state = input(), prepared = prepareStyleRanking(state);
  const slot = prepared.request.candidates[0].candidateId;
  const getter = { get candidateIds() { throw new Error("do not execute accessor"); } };
  for (const value of [null, {}, [], "", JSON.stringify(choose(prepared, 0)), { candidateIds: [] },
    { candidateIds: [slot, slot] }, { candidateIds: ["unknown"] }, { candidateIds: [1] }, { candidateIds: Array(1) },
    { candidateIds: [slot], explanation: "fake safety claim" }, { candidateIds: [slot], score: 10 },
    Object.create({ candidateIds: [slot] }), getter, { candidateIds: Object.assign([slot], { metadata: "fake" }) },
    new Proxy({}, { ownKeys() { throw new Error("bad proxy"); } }),
  ]) fallback(prepared, state, value, "invalid_response");
});

test("missing hard-eligible candidates and extreme context never generate a provider request", () => {
  for (const state of [
    { ...input(), wardrobe: [] },
    { ...input(), context: { ...context, temperatureC: -30 } },
    { ...input(), context: { ...context, precipitation: "snow" } },
  ]) {
    const prepared = prepareStyleRanking(state);
    assert.deepEqual(prepared.offlineLooks, []);
    assert.equal(prepared.request, null);
    fallback(prepared, state, { candidateIds: ["g7-look-1"] }, "no_candidates");
  }
});

test("malformed local snapshots are rejected safely and never produce requests", () => {
  const state = input(), prepared = prepareStyleRanking(state);
  for (const malformed of [
    null, { ...state, generation: -1 }, { ...state, generation: Infinity }, { ...state, allowModelRanking: "yes" },
    { ...state, profile: { ...state.profile, preferredColors: Array(2) } },
    { ...state, wardrobe: Array(1) }, { ...state, actor: "illegal" }, { ...state, context: { ...state.context, weatherProvider: "fake" } },
  ]) {
    const invalid = prepareStyleRanking(malformed);
    assert.deepEqual(invalid.offlineLooks, []);
    assert.equal(invalid.request, null);
    assert.deepEqual(prepared.resolve(malformed, choose(prepared, 0)), { source: "deterministic", reason: "invalid_input", looks: [] });
  }
});

test("ambiguously duplicated item IDs and laundry never enter output", () => {
  const state = input();
  state.wardrobe.push({ ...state.wardrobe[0], available: false });
  const prepared = prepareStyleRanking(state);
  for (const look of prepared.offlineLooks) assert.ok(!look.itemIds.includes("private-top") && !look.itemIds.includes("private-in-laundry"));
});

test("one candidate or identical selected overlaps require no provider payload", () => {
  for (const state of [
    { ...input(), wardrobe: wardrobe.slice(0, 3) },
    { ...input(), profile: { ...profile, preferredColors: ["Private free-text label"], preferredStyles: ["creator:Private Muse"] } },
  ]) {
    const prepared = prepareStyleRanking(state);
    assert.ok(prepared.offlineLooks.length);
    assert.equal(prepared.request, null);
    fallback(prepared, state, { candidateIds: ["g7-look-1"] }, "no_signal");
  }
});

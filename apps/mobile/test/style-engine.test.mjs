/** Exercise the exact pure styling functions consumed by the offline UI. */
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
const scratch = mkdtempSync(join(tmpdir(), "snaplist-style-engine-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
execFileSync(process.execPath, [
  require.resolve("typescript/bin/tsc"), "src/style/types.ts", "src/style/engine.ts",
  "--rootDir", "src", "--outDir", scratch, "--module", "commonjs", "--target", "es2020",
  "--strict", "--noUncheckedIndexedAccess", "--skipLibCheck", "--moduleResolution", "node",
], { cwd: mobileRoot, stdio: "pipe" });
const { recommendOutfits, recommendShoppingGaps } = require(join(scratch, "style", "engine.js"));

const profile = Object.freeze({ preferredColors: ["navy"], preferredStyles: ["minimal"], avoidColors: ["orange"], traditions: [], favoriteCreators: [], budgetCad: 120 });
const mild = Object.freeze({ occasion: "work", activity: "office", temperatureC: 20, precipitation: "none", dressCode: "business" });
function item(id, category, extra = {}) {
  return { id, category, name: id, color: "gray", warmth: 1, styles: ["business"], occasions: ["work", "office"], available: true, ...extra };
}
const basic = Object.freeze([item("top", "top"), item("pants", "bottom", { color: "navy" }), item("shoes", "shoes"), item("bag", "bag"), item("watch", "accessory")]);
const ids = (outfit) => new Set(outfit.itemIds);
const expectIncludes = (outfit, ...expected) => expected.forEach((id) => assert.ok(ids(outfit).has(id), `missing ${id}: ${JSON.stringify(outfit)}`));

test("daily outfit consists exclusively of available owned IDs, full separates, shoes, and matching extras", () => {
  const before = structuredClone(basic);
  const result = recommendOutfits(basic, profile, mild);
  assert.equal(result.length, 1);
  expectIncludes(result[0], "top", "pants", "shoes", "bag", "watch");
  assert.equal(new Set(result[0].itemIds).size, result[0].itemIds.length);
  assert.ok(result[0].itemIds.every((id) => basic.some((entry) => entry.id === id)));
  assert.deepEqual(JSON.parse(result[0].id), result[0].itemIds);
  assert.match(result[0].reason, /owned wardrobe items only/);
  assert.match(result[0].reason, /dress-code tags match/);
  assert.match(result[0].reason, /explicit occasion tag matches/);
  assert.match(result[0].reason, /explicit activity tag matches/);
  assert.match(result[0].reason, /metadata heuristics/);
  assert.deepEqual(basic, before);
});

test("dress replaces top and bottom instead of mixing mutually exclusive bases", () => {
  const wardrobe = [item("dress", "dress"), ...basic];
  const outfits = recommendOutfits(wardrobe, profile, mild);
  assert.ok(outfits.length > 1);
  const dress = outfits.find((outfit) => ids(outfit).has("dress"));
  assert.ok(dress);
  expectIncludes(dress, "dress", "shoes");
  assert.ok(!ids(dress).has("top") && !ids(dress).has("pants"));
});

test("no suitable shoes, no base, or empty wardrobe returns empty honestly", () => {
  assert.deepEqual(recommendOutfits(basic.filter((entry) => entry.category !== "shoes"), profile, mild), []);
  assert.deepEqual(recommendOutfits(basic.filter((entry) => entry.category !== "top"), profile, mild), []);
  assert.deepEqual(recommendOutfits([], profile, mild), []);
});

test("hard avoids, unavailable items, malformed entries, duplicate IDs fail closed", () => {
  const wardrobe = [
    ...basic,
    item("blocked", "top", { available: false }),
    item("ambiguous", "top"), item("ambiguous", "bottom"),
    item("avoid", "top", { color: " Orange " }),
    item("mistyped", "top", { warmth: "1" }),
    item("bad", "top", { styles: [3] }),
    item("wrong category", "unknown"),
    item("  trim", "top"),
    item("malformed", "top", { available: "true" }),
    null,
  ];
  const outfits = recommendOutfits(wardrobe, profile, mild);
  assert.deepEqual(outfits, recommendOutfits(basic, profile, mild));
  const duplicateReady = [ ...basic, item("top", "top", { available: false }) ];
  assert.deepEqual(recommendOutfits(duplicateReady, profile, mild), []);
  assert.deepEqual(recommendOutfits([...duplicateReady].reverse(), profile, mild), []);
});

test("formal dress code is never inferred from name, color, or occasion-free item", () => {
  const formal = { ...mild, dressCode: "formal" };
  assert.deepEqual(recommendOutfits(basic, profile, formal), []);
  const explicit = basic.map((entry) => ({ ...entry, styles: entry.category === "bag" ? ["casual"] : [" Formal "] }));
  const result = recommendOutfits(explicit, profile, formal);
  assert.equal(result.length, 1);
  assert.ok(!ids(result[0]).has("bag"));
  expectIncludes(result[0], "top", "pants", "shoes");
  assert.ok(recommendOutfits(basic, profile, { ...mild, dressCode: "any" }).length > 0);
});

test("Edmonton cold weather requires warm owned base, proper footwear and outerwear", () => {
  const cold = { ...mild, temperatureC: -10 };
  const warmer = basic.map((entry) => ({ ...entry, warmth: 2 }));
  assert.deepEqual(recommendOutfits(warmer, profile, cold), []);
  const coats = [item("light", "outerwear"), item("warm", "outerwear", { warmth: 3 })];
  const result = recommendOutfits([...warmer, ...coats], profile, cold);
  assert.equal(result.length, 1);
  expectIncludes(result[0], "warm", "top", "pants", "shoes");
  assert.ok(!ids(result[0]).has("light"));
  assert.match(result[0].reason, /layer based on entered weather/);
  assert.deepEqual(recommendOutfits([...basic, ...coats], profile, cold), []);
});

test("precipitation requires explicit suitability tags on shoes and outerwear, never name inference", () => {
  const rain = { ...mild, precipitation: "rain" };
  const coat = item("waterproof raincoat", "outerwear");
  assert.deepEqual(recommendOutfits([...basic, coat], profile, rain), []);
  const rainShoes = item("waterproof shoes", "shoes", { styles: ["business", "waterproof"] });
  assert.deepEqual(recommendOutfits([...basic, coat, rainShoes], profile, rain), []);
  const rainCoat = { ...coat, styles: ["business", "rain-ready"] };
  const outfits = recommendOutfits([...basic, rainShoes, rainCoat], profile, rain);
  assert.equal(outfits.length, 1);
  expectIncludes(outfits[0], rainShoes.id, rainCoat.id);
  assert.match(outfits[0].reason, /explicit precipitation tags/);
  const snow = { ...mild, temperatureC: -5, precipitation: "snow" };
  const warmBase = basic.map((entry) => ({ ...entry, warmth: 2 }));
  assert.deepEqual(recommendOutfits([...warmBase, { ...rainCoat, warmth: 3 }], profile, snow), []);
  const snowOutfit = recommendOutfits([...warmBase,
    item("snow boots", "shoes", { warmth: 3, styles: ["business", "snow-ready"] }),
    item("snow coat", "outerwear", { warmth: 3, styles: ["business", "snow-ready"] }),
  ], profile, snow)[0];
  expectIncludes(snowOutfit, "snow boots", "snow coat");
});

test("heat avoids heavy main pieces and unnecessary outerwear; extreme temperatures are unsupported", () => {
  const hot = { ...mild, temperatureC: 33 };
  const heavy = item("heavy", "top", { warmth: 3, color: "navy", styles: ["business", "minimal"] });
  const result = recommendOutfits([...basic, heavy, item("coat", "outerwear", { warmth: 3 }), item("heavy boots", "shoes", { warmth: 3, color: "navy" })], profile, hot);
  assert.equal(result.length, 1);
  assert.ok(!ids(result[0]).has("heavy") && !ids(result[0]).has("coat") && !ids(result[0]).has("heavy boots"));
  for (const temperatureC of [-26, 41, NaN, Infinity, "20"]) {
    assert.deepEqual(recommendOutfits(basic, profile, { ...mild, temperatureC }), []);
    assert.deepEqual(recommendShoppingGaps(basic, profile, { ...mild, temperatureC }), []);
  }
});

test("occasion and activity drive ranking only by recorded explicit tags and unmatched preferences remain honest", () => {
  const tagged = item("party", "top", { occasions: ["wedding", "dancing"] });
  const plain = item("plain", "top", { occasions: [] });
  const wardrobe = [tagged, plain, ...basic.filter((entry) => entry.category !== "top")];
  const context = { ...mild, occasion: " Wedding ", activity: "dancing" };
  const result = recommendOutfits(wardrobe, profile, context);
  expectIncludes(result[0], "party");
  assert.match(result[0].reason, /explicit occasion tag matches/);
  const uncertain = recommendOutfits(wardrobe, profile, { ...context, occasion: "conference", activity: "presentation" })[0];
  assert.match(uncertain.reason, /no matching occasion tag; verify suitability/);
  assert.match(uncertain.reason, /no matching activity tag; verify suitability/);
});

test("custom cultural and creator influences are matched from explicit namespaced tags only", () => {
  const selected = { ...profile, traditions: [" Lunar New Year "], favoriteCreators: ["My Star"] };
  const untagged = item("Lunar New Year My Star outfit", "top");
  const tagged = item("tagged", "top", { styles: ["business", "tradition:lunar new year", "creator:my star"] });
  const wardrobe = [untagged, tagged, ...basic.filter((entry) => entry.category !== "top")];
  const result = recommendOutfits(wardrobe, selected, mild);
  expectIncludes(result[0], "tagged");
  assert.match(result[0].reason, /explicitly selected tradition tags/);
  assert.match(result[0].reason, /explicitly selected creator tags \(style inspiration only\)/);
  const missing = recommendOutfits([untagged, ...basic.filter((entry) => entry.category !== "top")], selected, mild)[0];
  assert.match(missing.reason, /selected tradition not represented by item tags/);
  assert.match(missing.reason, /selected creator not represented by item tags/);
  assert.doesNotMatch(missing.reason, /My Star|Lunar New Year/);
});

test("reordering input preserves ranked result, ID delimiter cannot collide, shortlist caps at three", () => {
  const wardrobe = [
    ...basic,
    ...Array.from({ length: 14 }, (_, index) => item(`shirt|${index}`, "top", { color: index === 6 ? "navy" : "white" })),
    ...Array.from({ length: 12 }, (_, index) => item(`pant,${index}`, "bottom")),
    ...Array.from({ length: 10 }, (_, index) => item(`shoes\"${index}`, "shoes")),
  ];
  const a = recommendOutfits(wardrobe, profile, mild);
  assert.equal(a.length, 3);
  assert.deepEqual(a, recommendOutfits([...wardrobe].reverse(), profile, mild));
  assert.equal(new Set(a.map(({ id }) => id)).size, a.length);
  for (const outfit of a) assert.deepEqual(JSON.parse(outfit.id), outfit.itemIds);
});

test("matching wardrobe does not generate shopping suggestions; no bag/accessory upsell", () => {
  assert.deepEqual(recommendShoppingGaps(basic, profile, mild), []);
  assert.deepEqual(recommendShoppingGaps(basic.filter(({ category }) => !["bag", "accessory"].includes(category)), profile, mild), []);
  assert.deepEqual(recommendShoppingGaps([item("dress", "dress"), item("shoes", "shoes")], profile, mild), []);
});

test("missing required categories generate only potential gaps, explicit budget shares, compatible owned IDs", () => {
  const cold = { ...mild, temperatureC: 2, precipitation: "rain" };
  const wardrobe = basic.filter(({ category }) => category !== "top");
  const gaps = recommendShoppingGaps(wardrobe, { ...profile, budgetCad: 99.99 }, cold);
  assert.deepEqual(gaps.map(({ category }) => category), ["top", "outerwear", "shoes"]);
  assert.ok(gaps.reduce((sum, gap) => sum + gap.budgetCad, 0) <= 99.99);
  for (const gap of gaps) {
    assert.ok(gap.budgetCad > 0);
    assert.ok(gap.compatibleItemIds.includes("pants"));
    assert.ok(!gap.compatibleItemIds.includes("shoes"));
    assert.ok(gap.compatibleItemIds.every((id) => wardrobe.some((entry) => entry.id === id)));
    assert.match(gap.reason, /potential category gap, not a product or price recommendation/);
    assert.match(gap.reason, /Check unrecorded or unavailable items first/);
  }
});

test("shopping without meaningful owned context or positive explicit budget stays empty", () => {
  assert.deepEqual(recommendShoppingGaps([], profile, mild), []);
  assert.deepEqual(recommendShoppingGaps([item("bag", "bag")], profile, mild), []);
  const wardrobe = [item("top", "top")];
  for (const budgetCad of [0, -1, NaN, Infinity, "100", 0.01]) {
    assert.deepEqual(recommendShoppingGaps(wardrobe, { ...profile, budgetCad }, mild), []);
  }
});

test("malformed context/profile cannot be interpreted as valid input", () => {
  for (const altered of [null, { ...mild, occasion: false }, { ...mild, precipitation: "fog" }, { ...mild, activity: 10 }]) {
    assert.deepEqual(recommendOutfits(basic, profile, altered), []);
  }
  assert.deepEqual(recommendOutfits(basic, { ...profile, preferredStyles: [false] }, mild), []);
  assert.deepEqual(recommendShoppingGaps(basic, null, mild), []);
  assert.deepEqual(recommendOutfits(null, profile, mild), []);
});

test("sparse tag arrays in item or profile are malformed, not missing values to trim", () => {
  const sparse = new Array(2);
  sparse[1] = "business";
  const malformed = item("sparse", "top", { styles: sparse });
  assert.deepEqual(recommendOutfits([...basic, malformed], profile, mild), recommendOutfits(basic, profile, mild));
  assert.deepEqual(recommendOutfits([...basic.filter((entry) => entry.category !== "top"), malformed], profile, mild), []);
  assert.deepEqual(recommendOutfits(basic, { ...profile, preferredStyles: sparse }, mild), []);
  assert.deepEqual(recommendShoppingGaps(basic, { ...profile, traditions: sparse }, mild), []);
  const sparseOccasion = item("sparse-occasion", "top", { occasions: sparse });
  assert.deepEqual(recommendOutfits([...basic, sparseOccasion], profile, mild), recommendOutfits(basic, profile, mild));
});

test("compatibility cap reserves qualified base clothing before high-score optional extras", () => {
  const top = item("base-top", "top", { occasions: [] });
  const wardrobe = [top, ...Array.from({ length: 12 }, (_, i) =>
    item(`bag-${i}`, "bag", { color: "navy", styles: ["business", "minimal"] })),
  ...Array.from({ length: 12 }, (_, i) =>
    item(`accessory-${i}`, "accessory", { color: "navy", styles: ["business", "minimal"] }))];
  const gaps = recommendShoppingGaps(wardrobe, profile, mild);
  assert.deepEqual(gaps.map(({ category }) => category), ["bottom", "shoes"]);
  for (const gap of gaps) {
    assert.equal(gap.compatibleItemIds.length, 8);
    assert.equal(gap.compatibleItemIds[0], top.id);
  }
  assert.deepEqual(gaps, recommendShoppingGaps([...wardrobe].reverse(), profile, mild));
});

test("decimal cent budget is conservative even when binary addition rounds upward", () => {
  const threeGaps = [item("top", "top")];
  const context = { ...mild, temperatureC: 2, precipitation: "rain" };
  for (const budgetCad of [0.3, 0.29, 0.299, 0.09, 1.01, 99.99]) {
    const gaps = recommendShoppingGaps(threeGaps, { ...profile, budgetCad }, context);
    assert.equal(gaps.length, 3);
    const displayedSum = gaps.reduce((sum, gap) => sum + gap.budgetCad, 0);
    assert.ok(displayedSum <= budgetCad, `${displayedSum} exceeds ${budgetCad}`);
    assert.ok(gaps.every((gap) => gap.budgetCad > 0 && Number(gap.budgetCad.toFixed(2)) === gap.budgetCad));
  }
  const singleGap = basic.filter((entry) => entry.category !== "shoes");
  assert.equal(recommendShoppingGaps(singleGap, { ...profile, budgetCad: 0.29 }, mild)[0].budgetCad, 0.29);
  assert.equal(recommendShoppingGaps(singleGap, { ...profile, budgetCad: 0.299 }, mild)[0].budgetCad, 0.29);
  assert.deepEqual(recommendShoppingGaps(threeGaps, { ...profile, budgetCad: 1e30 }, context), []);
});

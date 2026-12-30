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
const scratch = mkdtempSync(join(tmpdir(), "snaplist-style-inspiration-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
execFileSync(process.execPath, [
  require.resolve("typescript/bin/tsc"), "src/style/types.ts", "src/style/engine.ts", "src/style/inspiration.ts",
  "--rootDir", "src", "--outDir", scratch, "--module", "commonjs", "--target", "es2020",
  "--strict", "--noUncheckedIndexedAccess", "--skipLibCheck", "--moduleResolution", "node",
], { cwd: mobileRoot, stdio: "pipe" });
const { createStyleReference, upsertStyleReference, removeStyleReference, previewStyleReference } =
  require(join(scratch, "style", "inspiration.js"));

const reference = (extra = {}) => ({ id: "ref-1", label: "My reference", colors: [" Navy "], styles: ["minimal"],
  categories: ["bag"], occasions: ["office"], ...extra });
const profile = { preferredColors: ["gray"], preferredStyles: ["business"], avoidColors: ["orange"],
  traditions: [], favoriteCreators: [], budgetCad: 50 };
const mild = { occasion: "meeting", activity: "office", temperatureC: 20, precipitation: "none", dressCode: "business" };
const item = (id, category, extra = {}) => ({ id, name: id, category, color: "gray", warmth: 1,
  styles: ["business"], occasions: ["office"], available: true, ...extra });
const wardrobe = [
  item("plain", "top"),
  item("navy", "top", { color: "navy", styles: ["business", "minimal"] }),
  item("pants", "bottom"), item("shoes", "shoes"), item("bag", "bag"),
];

test("normalizes explicit distinct traits and retains only optional user labels, with independent copies", () => {
  const original = reference({ creatorLabel: " My favorite star ", cultureLabel: " User label ", traditionLabel: " Holiday " });
  const r = createStyleReference(original);
  assert.equal(r.creatorLabel, "My favorite star");
  assert.equal(r.cultureLabel, "User label");
  assert.deepEqual(r.colors, ["navy"]);
  r.colors.push("gray");
  assert.deepEqual(original.colors, [" Navy "]);
  assert.ok(createStyleReference(reference()));
  assert.equal(createStyleReference(reference()).creatorLabel, undefined);
});

test("requires real explicit non-empty distinct traits and rejects unexpected structured attributes", () => {
  for (const extra of [
    { colors: [], styles: [], categories: [], occasions: [] },
    { creatorLabel: "" }, { cultureLabel: 7 }, { traditionLabel: undefined },
    { label: "" }, { id: " trim " }, { categories: ["hat"] }, { categories: ["bag", "bag"] },
    { styles: ["minimal", " Minimal "] }, { colors: ["unknown"] }, { occasions: ["any"] },
    { colors: new Array(2) }, { styles: Array(13).fill("tag") }, { label: "x".repeat(81) },
    { ethnicity: "inferred" }, { photoUri: "noop" }, { model: "real" }, { url: "example" },
  ]) assert.equal(createStyleReference(reference(extra)), null, JSON.stringify(extra));
  let calls = 0;
  const getter = reference();
  Object.defineProperty(getter, "label", { get() { calls++; return "label"; } });
  assert.equal(createStyleReference(getter), null);
  assert.equal(calls, 0);
});

test("pure reference library can add, edit, remove; strict cap and ambiguous IDs rejected", () => {
  const empty = Object.freeze([]);
  const one = upsertStyleReference(empty, reference());
  const two = upsertStyleReference(one, reference({ id: "ref-2" }));
  const edited = upsertStyleReference(two, reference({ label: "New" }));
  assert.equal(edited[0].label, "New");
  assert.equal(two[0].label, "My reference");
  assert.equal(empty.length, 0);
  assert.deepEqual(removeStyleReference(edited, "ref-1").map(r => r.id), ["ref-2"]);
  assert.equal(upsertStyleReference([one[0], one[0]], reference()), null);
  assert.equal(removeStyleReference([one[0], one[0]], "ref-1"), null);
  const full = Array.from({ length: 50 }, (_, i) => createStyleReference(reference({ id: "id-" + i })));
  assert.equal(upsertStyleReference(full, reference()), null);
  assert.equal(upsertStyleReference(full, reference({ id: "id-0" })).length, 50);
});

test("actual complete owned look ranks exact explicit matches ahead of partial, no mutation", () => {
  const before = structuredClone({ wardrobe, profile, mild });
  const preview = previewStyleReference(reference(), wardrobe, profile, mild);
  assert.equal(preview.status, "matched");
  assert.equal(preview.limitation, "bounded_local_metadata_match");
  assert.ok(preview.looks[0].outfit.itemIds.includes("navy"));
  assert.deepEqual(preview.looks[0].missing, []);
  assert.equal(preview.looks[0].matched.length, 4);
  assert.ok(preview.looks[1].missing.some(t => t.kind === "style"));
  assert.ok(preview.looks.every(l => l.outfit.itemIds.every(id => wardrobe.some(i => i.id === id && i.available))));
  assert.deepEqual({ wardrobe, profile, mild }, before);
  assert.deepEqual(preview, previewStyleReference(reference(), [...wardrobe].reverse(), profile, mild));
});

test("reference never overrides avoids, availability, dress code or duplicate IDs", () => {
  const input = [
    ...wardrobe, item("orange", "top", { color: "orange" }),
    item("unavailable", "top", { available: false, color: "navy" }),
    item("too-casual", "top", { styles: ["minimal"], color: "navy" }),
    item("navy", "top", { available: false }),
  ];
  const p = previewStyleReference(reference({ colors: ["orange", "navy"] }), input, profile, mild);
  assert.equal(p.status, "matched");
  assert.ok(p.looks.every(l => !l.outfit.itemIds.some(id => ["orange", "unavailable", "too-casual", "navy"].includes(id))));
  assert.ok(p.looks.every(l => l.missing.some(t => t.value === "orange")));
  assert.ok(p.looks.every(l => l.missing.some(t => t.value === "navy")));
  assert.deepEqual(p, previewStyleReference(reference({ colors: ["orange", "navy"] }), [...input].reverse(), profile, mild));
});

test("unsupported temperatures and absence of weather-safe clothing abstain", () => {
  const cold = { ...mild, temperatureC: -10, precipitation: "snow" };
  assert.equal(previewStyleReference(reference(), wardrobe, profile, cold).reason, "no_eligible_look");
  assert.deepEqual(previewStyleReference(reference(), wardrobe, profile, { ...cold, temperatureC: -26 }),
    { status: "unsupported", reason: "weather_outside_local_model" });
  const warm = wardrobe.map(i => ({ ...i, warmth: 2, styles: [...i.styles, "snow-ready"] }));
  warm.push(item("warm-coat", "outerwear", { warmth: 3, styles: ["business", "snow-ready"] }));
  const p = previewStyleReference(reference(), warm, profile, cold);
  assert.equal(p.status, "matched");
  assert.ok(p.looks.every(l => l.outfit.itemIds.includes("warm-coat")));
});

test("labels never infer appearance or canonical identity; exact trait type and metadata only", () => {
  const userLabels = { creatorLabel: "Fictional star", cultureLabel: "Fictional culture", traditionLabel: "Fictional event" };
  const notes = reference({ colors: [], styles: ["office"], categories: [], occasions: ["business"], ...userLabels });
  const result = previewStyleReference(notes, wardrobe, profile, mild);
  assert.equal(result.status, "no_match");
  assert.equal(result.reason, "no_matching_candidate");
  assert.deepEqual(result.missing, [{ kind: "style", value: "office" }, { kind: "occasion", value: "business" }]);
  const labelled = wardrobe.map(i => ({ ...i, name: "Fictional star", styles: [...i.styles, "creator:fictional star"] }));
  assert.deepEqual(result, previewStyleReference(notes, labelled, profile, mild));
  assert.deepEqual(previewStyleReference(reference(userLabels), wardrobe, profile, mild),
    previewStyleReference(reference(), wardrobe, profile, mild));
});

test("category-targeted pass can surface a dress not in the normal top-three shortlist", () => {
  const crowded = [...wardrobe, ...Array.from({ length: 6 }, (_, i) => item("top-" + i, "top", { styles: ["business", "minimal"] })),
    item("the-dress", "dress", { color: "white", occasions: [] })];
  const p = previewStyleReference(reference({ colors: [], styles: [], categories: ["dress"], occasions: [] }), crowded, profile, mild);
  assert.equal(p.status, "matched");
  assert.ok(p.looks.every(l => l.outfit.itemIds.includes("the-dress") && !l.outfit.itemIds.includes("pants")));
});

test("malformed, over-bound or unsupported inputs fail closed; no recommendation generated by a label alone", () => {
  const argumentsFor = (w, p, c) => previewStyleReference(reference(), w, p, c);
  assert.equal(argumentsFor(new Array(1001).fill(wardrobe[0]), profile, mild).reason, "wardrobe");
  assert.equal(argumentsFor(new Array(3), profile, mild).reason, "wardrobe");
  assert.equal(argumentsFor([{ ...wardrobe[0], available: "true" }], profile, mild).reason, "wardrobe");
  assert.equal(argumentsFor(wardrobe, { ...profile, avoidColors: [false] }, mild).reason, "profile");
  assert.equal(argumentsFor(wardrobe, profile, { ...mild, temperatureC: NaN }).reason, "context");
  assert.equal(argumentsFor(wardrobe, profile, { ...mild, precipitation: "hail" }).reason, "context");
  assert.equal(previewStyleReference({}, wardrobe, profile, mild).reason, "reference");
  assert.equal(argumentsFor([], profile, mild).reason, "no_eligible_look");
});

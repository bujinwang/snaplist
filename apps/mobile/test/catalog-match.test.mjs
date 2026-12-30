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
const scratch = mkdtempSync(join(tmpdir(), "snaplist-catalog-match-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
execFileSync(process.execPath, [
  require.resolve("typescript/bin/tsc"), "src/style/types.ts", "src/style/engine.ts", "src/style/catalogMatch.ts",
  "--rootDir", "src", "--outDir", scratch, "--module", "commonjs", "--target", "es2020",
  "--strict", "--noUncheckedIndexedAccess", "--skipLibCheck", "--moduleResolution", "node",
], { cwd: mobileRoot, stdio: "pipe" });
const { previewCatalogMatches } = require(join(scratch, "style", "catalogMatch.js"));
const { recommendShoppingGaps } = require(join(scratch, "style", "engine.js"));
const profile = { preferredColors: ["navy"], preferredStyles: ["classic"], avoidColors: ["orange"], traditions: [],
  favoriteCreators: [], budgetCad: 90 };
const mild = { occasion: "work", activity: "office", temperatureC: 20, precipitation: "none", dressCode: "business" };
const item = (id, category, extra={}) => ({ id, category, name: id, color: "gray", warmth: 1, styles: ["business"], occasions: ["work"], available: true, ...extra });
const wardrobe = [item("pants", "bottom"), item("shoes", "shoes")];
const f = (extra={}) => ({ id: "example", name: "Synthetic only", source: { kind: "synthetic_fixture", label: "Test example", observedOn: "2028-02-29" },
  category: "top", color: "navy", styles: ["business", "classic"], occasions: ["work"], warmth: 1,
  brand: "Fixture brand", sizes: ["M"], regions: ["CA"], currency: "CAD", priceCents: 2000,
  compatibleOwnedItemIds: ["pants"], ...extra });
const run = (fixtures, criteria={}, asOf="2028-03-01", w=wardrobe, p=profile, c=mild) =>
  previewCatalogMatches(fixtures, criteria, asOf, w, p, c);

test("only explicit synthetic examples, current gap and current owned pairing, no mutation or invented records", () => {
  const fixtures = [f()];
  const before = structuredClone({ fixtures, wardrobe, profile, mild });
  const result = run(fixtures, { size: " M ", region: "ca", brands: ["fixture brand"], requiredStyles: ["classic"] });
  assert.equal(result.status, "matched");
  assert.equal(result.matches[0].gapCategory, "top");
  assert.equal(result.matches[0].candidate.id, "example");
  assert.equal(result.matches[0].candidate.source.kind, "synthetic_fixture");
  assert.equal(result.matches[0].notice, "synthetic_example_not_verified_price_or_stock");
  assert.equal(result.totalExampleCents, 2000);
  result.matches[0].candidate.styles.push("mutated");
  assert.deepEqual({ fixtures, wardrobe, profile, mild }, before);
  assert.deepEqual(result.matches[0].compatibleOwnedItemIds, ["pants"]);
});

test("current engine gap required; no optional accessory upsell, absent budget or entire-wardrobe sales", () => {
  assert.equal(run([f()], {}, "2028-03-01", [...wardrobe, item("shirt", "top")]).reason, "no_validated_gap_or_budget");
  assert.equal(run([f()], {}, "2028-03-01", [], profile).reason, "no_validated_gap_or_budget");
  assert.equal(run([f()], {}, "2028-03-01", wardrobe, { ...profile, budgetCad: 0 }).reason, "no_validated_gap_or_budget");
  assert.equal(run([f({ category: "bag" })]).reason, "no_eligible_fixture");
  assert.equal(run([f({ category: "shoes" })]).reason, "no_eligible_fixture");
});

test("deterministic one-per-gap ranking explicit desired style, preferred color, price, ID; no affiliate influence", () => {
  const options = [f({ id: "higher", priceCents: 3000 }),
    f({ id: "low-z", priceCents: 1500 }), f({ id: "low-a", priceCents: 1500 }),
    f({ id: "cheap", priceCents: 500, color: "black", styles: ["business"] })];
  const p = run(options, { desiredStyles: ["classic"] });
  assert.equal(p.status, "matched");
  assert.equal(p.matches.length, 1);
  assert.equal(p.matches[0].candidate.id, "low-a");
  assert.deepEqual(p.matches[0].matchedDesiredStyles, ["classic"]);
  assert.deepEqual(p, run([...options].reverse(), { desiredStyles: ["classic"] }, "2028-03-01", [...wardrobe].reverse()));
  assert.equal(run([f({ commissionCents: 5 })]).reason, "catalogue");
});

test("explicit date validity and freshness 30 days inclusive; future/old examples excluded", () => {
  const dateFixture = (id, date) => f({ id, source: { kind: "synthetic_fixture", label: "example", observedOn: date } });
  const p = run([dateFixture("fresh", "2028-01-31"), dateFixture("old", "2028-01-30"), dateFixture("future", "2028-03-02")]);
  assert.equal(p.status, "matched");
  assert.equal(p.matches[0].candidate.id, "fresh");
  assert.equal(p.staleCount, 1);
  assert.equal(p.futureCount, 1);
  assert.equal(run([dateFixture("old", "2028-01-30")]).reason, "no_eligible_fixture");
  for (const date of ["2027-02-29", "2000-02-30", "1900-02-29", "0000-01-01", "2028-2-01", "2028-01-01T00:00:00Z"]) {
    assert.equal(run([f()], {}, date).reason, "date");
    assert.equal(run([dateFixture("bad", date)]).reason, "catalogue");
  }
});

test("size, region, brand, style must match explicit criteria; empty option lists cannot claim compatibility", () => {
  for (const criteria of [{ size: "XL" }, { region: "US" }, { brands: ["other"] }, { requiredStyles: ["casual"] }])
    assert.equal(run([f()], criteria).reason, "no_eligible_fixture");
  assert.equal(run([f({ sizes: [] })], { size: "M" }).reason, "no_eligible_fixture");
  assert.equal(run([f({ regions: [] })], { region: "CA" }).reason, "no_eligible_fixture");
  assert.equal(run([f()], { desiredStyles: ["unmatched"] }).status, "matched");
  assert.equal(run([f()], { size: "unknown" }).reason, "criteria");
  assert.equal(run([f()], { ethnicity: "inferred" }).reason, "criteria");
});

test("duplicate IDs across all dates excluded; no identical metadata to currently owned or unavailable pieces", () => {
  assert.equal(run([f(), f({ color: "gray" })]).reason, "no_eligible_fixture");
  const unavailable = item("owned-similar", "top", { available: false, color: "navy", styles: ["Classic", "business"] });
  assert.equal(run([f()], {}, "2028-03-01", [...wardrobe, unavailable]).reason, "no_eligible_fixture");
  assert.equal(run([f({ id: "pants" })]).reason, "no_eligible_fixture");
  assert.equal(run([f({ compatibleOwnedItemIds: ["not-owned"] })]).reason, "no_eligible_fixture");
  assert.equal(run([f({ compatibleOwnedItemIds: ["pants", "not-owned"] })]).reason, "no_eligible_fixture");
  assert.equal(run([f()], {}, "2028-03-01", [...wardrobe, item("pants", "bottom", { available: false })]).reason, "no_eligible_fixture");
});

test("hard weather and dress code constraints stay aligned with current local engine", () => {
  const cases = [
    [f({ color: "orange" }), wardrobe, mild],
    [f({ styles: ["casual"], occasions: [] }), wardrobe, mild],
    [f({ warmth: 3 }), wardrobe, { ...mild, temperatureC: 30 }],
    [f({ warmth: 1 }), wardrobe.map(i=>({...i,warmth:2})), { ...mild, temperatureC: -5 }],
    [f({ category: "outerwear", warmth: 1 }), wardrobe, {...mild,temperatureC: 5}],
    [f({ category: "outerwear", warmth: 3 }), wardrobe, {...mild,temperatureC: 5,precipitation:"rain"}],
    [f({ category: "outerwear", warmth: 3, styles:["business","rain-ready"] }), wardrobe.map(i=>({...i,warmth:2})), {...mild,temperatureC:-5,precipitation:"snow"}],
  ];
  for (const [candidate,w,c] of cases) {
    assert.ok(recommendShoppingGaps(w, profile, c).some(g=>g.category===candidate.category));
    assert.equal(run([candidate], {}, "2028-03-01", w, profile, c).status, "no_match");
  }
  const rain = {...mild,temperatureC:5,precipitation:"rain"};
  const outer = f({ category: "outerwear", warmth: 2, styles: ["business", "rain-ready"] });
  assert.equal(run([outer], {}, "2028-03-01", wardrobe, profile, rain).status, "matched");
  assert.equal(run([f()], {}, "2028-03-01", wardrobe, profile, {...mild,temperatureC:-26}).status, "unsupported");
});

test("whole cent pricing never exceeds recomputed shares or budget across several gaps", () => {
  const w = [item("top-owned", "top", { warmth: 2 })];
  const c = {...mild, temperatureC: -5, precipitation: "snow"};
  const p = {...profile, budgetCad: 0.30};
  const options = ["bottom","outerwear","shoes"].map(category => f({ id: category, category, warmth: 3,
    styles: ["business","snow-ready"], priceCents: 9, compatibleOwnedItemIds: ["top-owned"] }));
  const result = run(options, {}, "2028-03-01", w, p, c);
  assert.equal(result.status,"matched");
  assert.equal(result.matches.length,3);
  assert.equal(result.totalExampleCents,27);
  assert.ok(result.matches.every(m=>m.candidate.priceCents<=m.gapCapCents));
  assert.ok(result.totalExampleCents<=30);
  assert.equal(run(options.map(o=>({...o,priceCents:11})), {}, "2028-03-01", w, p, c).status, "no_match");
});

test("reject malformed or unknown fields, sparse/getter records and non-integer or non-CAD prices", () => {
  for (const extra of [
    { priceCents: 1.5 }, { priceCents: 0 }, { priceCents: Infinity }, { priceCents: "100" }, { currency: "USD" },
    { source: { kind: "live", label: "test", observedOn: "2028-03-01" } }, { stock: "available" }, { url: "example" },
    { color: "unknown" }, { category: "hat" }, { sizes: new Array(2) }, { compatibleOwnedItemIds: [] },
    { compatibleOwnedItemIds: ["pants","pants"] }, { brand: "unknown" }, { regions:["CA","ca"] },
  ]) assert.equal(run([f(extra)]).reason, "catalogue", JSON.stringify(extra));
  const getter = f();
  let called = 0;
  Object.defineProperty(getter, "priceCents", { get() { called++; return 100; } });
  assert.equal(run([getter]).reason, "catalogue");
  assert.equal(called, 0);
  assert.equal(run(new Array(501).fill(f())).reason, "catalogue");
  assert.equal(run([f()], {}, "2028-03-01", new Array(3)).reason, "wardrobe");
  assert.equal(run([f()], {}, "2028-03-01", wardrobe, {...profile,avoidColors:[false]}).reason, "profile");
  assert.equal(run([f()], {}, "2028-03-01", wardrobe, profile, {...mild,precipitation:"hail"}).reason, "context");
});

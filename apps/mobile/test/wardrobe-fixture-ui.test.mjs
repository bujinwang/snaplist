import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const entry = read("test/wardrobe-fixture/index.tsx");
const ui = read("test/wardrobe-fixture/FixtureScreen.tsx");

test("normal application entry, route, and Style remain independent of fixture UI/transport", () => {
  assert.equal(JSON.parse(read("package.json")).main, "index.ts");
  for (const path of ["index.ts", "App.tsx", "src/screens/StyleCompanion.tsx"]) {
    assert.doesNotMatch(read(path), /wardrobe-fixture|WardrobeFixtureClient|FixtureScreen/);
  }
  assert.match(entry, /__wardrobeFixtureEpoch/);
  assert.match(entry, /createWardrobeFixtureClient\(\{ origin: window\.location\.origin/);
  assert.match(entry, /An explicit local browser test relay is required/);
});

test("fixture UI accepts injected client only, readback and scope are fenced, and no storage or fallback", () => {
  assert.match(ui, /client: FixtureClient; isScopeCurrent: \(\) => boolean/);
  assert.match(ui, /const result = await client\.exportWardrobe\(\)/);
  assert.match(ui, /receipt && !receiptMatches\(next, receipt, value\.tombstones\)/);
  assert.match(ui, /if \(!isScopeCurrent\(\)\) \{ fail\(token, "stale"\)/);
  assert.match(ui, /setSnapshot\(null\)/);
  assert.match(ui, /snapshot\.wardrobe\.wardrobeRevision/);
  assert.match(ui, /recommendOutfits\(wardrobe, profile, context\)/);
  assert.doesNotMatch(ui, /localStorage|AsyncStorage|sessionStorage|useDrafts|fetch\s*\(|setTimeout|setInterval/);
  assert.match(ui, /Generated sample controls, no real personal records/);
});

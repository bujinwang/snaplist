/** Actual pure mock seller -> wardrobe preview bridge; all sources and IDs are synthetic. */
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
const scratch = mkdtempSync(join(tmpdir(), "snaplist-wardrobe-intake-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
execFileSync(process.execPath, [
  require.resolve("typescript/bin/tsc"), "src/style/wardrobeIntake.ts", "src/lib/mockData.ts",
  "--rootDir", "src", "--outDir", scratch, "--module", "commonjs", "--target", "es2020",
  "--strict", "--noUncheckedIndexedAccess", "--skipLibCheck", "--moduleResolution", "node",
], { cwd: mobileRoot, stdio: "pipe" });
const { prepareWardrobeIntakePreview, acceptWardrobeIntakePreview } = require(join(scratch, "style/wardrobeIntake.js"));
const { makeMockAttributes, createDraftItem } = require(join(scratch, "lib/mockData.js"));

const A = "anon_11111111-1111-4111-8111-111111111111";
const B = "anon_22222222-2222-4222-8222-222222222222";
const ITEM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CREATED = "2026-12-01T01:02:03.456Z";
const session = (overrides = {}) => ({ ready: true, mode: "mock", subject: A, isAnon: true, epoch: "epoch-1", ...overrides });
const selection = (overrides = {}) => ({ itemId: ITEM, revision: "selected-rev-1", ...overrides });
function syntheticDraft() {
  // Same shape produced by the unconfigured seller mock pipeline with no real capture seed.
  const draft = createDraftItem("single", undefined, ITEM);
  return {
    ...draft, idempotency_key: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", created_at: CREATED,
    status: "done", attributes: {
      ...makeMockAttributes(ITEM), category: "top", colors: ["navy", "cream"],
      needs_review: ["material"], // unrelated seller field is not carried into the wardrobe
    },
  };
}
function bound(draft = syntheticDraft(), overrides = {}) {
  return { origin: "observed_current_mock_capture", ownerSubject: A, ownerEpoch: "epoch-1",
    itemId: ITEM, revision: "selected-rev-1", draft, ...overrides };
}
function manual(overrides = {}) {
  return { confirmsOwnedForPersonalWear: true, confirmsPersonalFields: true,
    id: "personal-1", name: "My confirmed sample item", category: "accessory", color: "charcoal",
    warmth: 2, styles: ["everyday", "layered"], occasions: ["dinner"], available: false, ...overrides };
}
function preview(source = bound(), currentSession = session(), currentSelection = selection()) {
  const result = prepareWardrobeIntakePreview(currentSession, currentSelection, source);
  assert.equal(result.status, "preview", JSON.stringify(result));
  return result.preview;
}
function accept(source, prior, fields = manual(), occupied = [], currentSession = session(), currentSelection = selection()) {
  return acceptWardrobeIntakePreview(currentSession, currentSelection, source, prior, fields, occupied);
}

test("known exact synthetic draft creates only a narrow explicitly labeled personal preview, never an item", () => {
  const source = bound();
  const before = structuredClone(source);
  const result = prepareWardrobeIntakePreview(session(), selection(), source);
  assert.deepEqual(result, { status: "preview", preview: {
    provenance: { kind: "mock_seller_draft_preview", ownerSubject: A, ownerEpoch: "epoch-1",
      sourceItemId: ITEM, sourceRevision: "selected-rev-1", sourceCreatedAt: CREATED },
    sellerSample: { category: "top", colors: ["navy", "cream"] },
    requiresManualConfirmation: true,
  }});
  assert.equal(Object.hasOwn(result, "item"), false);
  assert.equal(Object.hasOwn(result.preview, "draft"), false);
  assert.ok(!JSON.stringify(result).includes("idempotency_key"));
  assert.ok(!JSON.stringify(result).includes("material"));
  assert.deepEqual(source, before);
  // No alias to mutable caller arrays.
  result.preview.sellerSample.colors.push("red");
  assert.deepEqual(source.draft.attributes.colors, ["navy", "cream"]);
});

test("only ready matching current mock anonymous session; no fallback when source or explicit selection absent", () => {
  const source = bound();
  for (const current of [null, session({ ready: false }), session({ mode: "live" }),
    session({ subject: "usr_11111111-1111-4111-8111-111111111111", isAnon: false }),
    session({ subject: "anon_unknown" }), session({ isAnon: false }),
    session({ epoch: "" }), session({ epoch: "epoch-1\n" }), session({ epoch: "file:///tmp/private" }),
    session({ subject: A + "\n" }), session({ subject: [A] }), session({ subject: B }),
    session({ epoch: "epoch-2" }), session({ extra: "unexpected" })]) {
    assert.equal(prepareWardrobeIntakePreview(current, selection(), source).status, "blocked");
  }
  assert.equal(prepareWardrobeIntakePreview(session(), null, source).status, "invalid");
  assert.equal(prepareWardrobeIntakePreview(session(), selection(), null).status, "blocked");
  // A raw current seller queue row does not establish owner capture evidence.
  assert.equal(prepareWardrobeIntakePreview(session(), selection(), source.draft).status, "blocked");
  assert.equal(prepareWardrobeIntakePreview(session(), selection(), { ...source, origin: "visible_seller_queue" }).status, "blocked");
});

test("never read a foreign or previous-epoch draft's attributes", () => {
  const foreign = syntheticDraft();
  let reads = 0;
  Object.defineProperty(foreign, "attributes", { enumerable: true, get() { reads++; throw Error("foreign read"); } });
  for (const source of [
    bound(foreign, { ownerSubject: B }),
    bound(foreign, { ownerEpoch: "old-epoch" }),
    bound(foreign, { ownerSubject: null }),
  ]) {
    assert.equal(prepareWardrobeIntakePreview(session(), selection(), source).status, "blocked");
  }
  assert.equal(reads, 0);
});

test("explicit exact selection and revision, rejects stale and malformed selection/no fallback", () => {
  const source = bound();
  for (const selected of [selection({ itemId: OTHER }), selection({ revision: "selected-rev-2" })]) {
    assert.equal(prepareWardrobeIntakePreview(session(), selected, source).status, "stale");
  }
  for (const selected of [selection({ itemId: [ITEM] }), selection({ itemId: ITEM + "\n" }),
    selection({ revision: null }), selection({ revision: "selected-rev-1\n" }),
    selection({ revision: "https://private.test/asset" }), selection({ itemId: "" })]) {
    assert.equal(prepareWardrobeIntakePreview(session(), selected, source).status, "invalid");
  }
  const different = bound({ ...source.draft, item_id: OTHER });
  assert.equal(prepareWardrobeIntakePreview(session(), selection(), different).status, "stale");
});

test("reject unfinished/failed/quota-blocked or malformed seller draft before any personal preview", () => {
  for (const status of ["queued", "running", "failed", "unknown", ["done"]]) {
    assert.equal(prepareWardrobeIntakePreview(session(), selection(), bound({ ...syntheticDraft(), status })).status, "ineligible");
  }
  for (const blocked_by_quota of [true, "false", 0, null]) {
    assert.equal(prepareWardrobeIntakePreview(session(), selection(), bound({ ...syntheticDraft(), blocked_by_quota })).status, "ineligible");
  }
  for (const created_at of ["2026-02-29T01:02:03.456Z", "0000-01-01T01:02:03.456Z", "yesterday", "2026-12-01T01:02:03.456Z\n"]) {
    assert.equal(prepareWardrobeIntakePreview(session(), selection(), bound({ ...syntheticDraft(), created_at })).status, "ineligible");
  }
});

test("reject real camera/live paths, server IDs, photo metadata, image capabilities or unknown draft fields", () => {
  const forbidden = [
    { capture_source: "camera" }, { capture_source: "unknown" }, { server_item_id: OTHER },
    { server_job_id: OTHER }, { source_uri: "file:///never-read" }, { source_uri: "" },
    { photo_content_type: "image/jpeg" }, { photo_byte_size: 1 }, { photo_sha256: "fixture-only" },
    { photo_filename: "never-open.jpg" }, { upload_state: "uploaded" }, { shutter_at: CREATED },
    { on_model_urls: ["fixture://never-open"] }, { on_model_urls: null },
    { prettified_url: "fixture://never-open" }, { cutout_url: "fixture://never-open" },
    { asset_pack: { item_id: ITEM } }, { bytes: new Uint8Array([1, 2, 3]) },
  ];
  for (const fields of forbidden) {
    assert.equal(prepareWardrobeIntakePreview(session(), selection(), bound({ ...syntheticDraft(), ...fields })).status, "ineligible");
  }
  assert.equal(prepareWardrobeIntakePreview(session(), selection(), bound({ ...syntheticDraft(), capture_source: "mock" })).status, "preview");
});

test("reject source unknown, ambiguous, inferred provider or needs-review category/color; no guessed category mapping", () => {
  const draft = syntheticDraft();
  for (const attrs of [undefined, null, { ...draft.attributes, model_version: "provider:live" },
    { ...draft.attributes, category: "other" }, { ...draft.attributes, category: ["top"] },
    { ...draft.attributes, colors: ["unknown"] }, { ...draft.attributes, colors: [] },
    { ...draft.attributes, colors: [" navy"] }, { ...draft.attributes, colors: ["navy", "Navy"] },
    { ...draft.attributes, colors: Array(1) }, { ...draft.attributes, colors: [0] },
    { ...draft.attributes, needs_review: ["category"] }, { ...draft.attributes, needs_review: ["colors"] },
    { ...draft.attributes, needs_review: null }, { ...draft.attributes, asset: "unexpected" }]) {
    assert.equal(prepareWardrobeIntakePreview(session(), selection(), bound({ ...draft, attributes: attrs })).status, "ineligible");
  }
});

test("acceptance requires same true mock scope and explicit personal ownership/manual fields; no implicit import", () => {
  const source = bound();
  const initial = preview(source);
  for (const fields of [manual({ confirmsOwnedForPersonalWear: false }), manual({ confirmsPersonalFields: false }),
    manual({ confirmsPersonalFields: "true" }), manual({ confirmsOwnedForPersonalWear: 1 })]) {
    assert.equal(accept(source, initial, fields).status, "confirmation_required");
  }
  const missingWarmth = manual();
  delete missingWarmth.warmth;
  assert.equal(accept(source, initial, missingWarmth).status, "invalid");
  const result = accept(source, initial);
  assert.deepEqual(result, { status: "accepted_preview", provenance: initial.provenance,
    item: { id: "personal-1", name: "My confirmed sample item", category: "accessory", color: "charcoal",
      warmth: 2, styles: ["everyday", "layered"], occasions: ["dinner"], available: false } });
  assert.notEqual(result.provenance, initial.provenance);
  // Seller metadata must not determine the personal field values.
  assert.notEqual(result.item.category, initial.sellerSample.category);
  assert.ok(!initial.sellerSample.colors.includes(result.item.color));
});

test("shoe and accessory source labels require manual category decision rather than automatic singular or bag mapping", () => {
  const shoe = syntheticDraft();
  shoe.attributes.category = "shoe";
  const shoeSource = bound(shoe);
  assert.equal(preview(shoeSource).sellerSample.category, "shoe");
  const bad = manual({ category: "shoe" });
  assert.equal(accept(shoeSource, preview(shoeSource), bad).status, "invalid");
  assert.equal(accept(shoeSource, preview(shoeSource), manual({ category: "shoes" })).status, "accepted_preview");
  const accessory = syntheticDraft();
  accessory.attributes.category = "accessory";
  const accessorySource = bound(accessory);
  assert.equal(accept(accessorySource, preview(accessorySource), manual({ category: "bag" })).item.category, "bag");
});

test("identity, selection revision, source deletion/rebinding or changed preview sample invalidate acceptance", () => {
  const source = bound(), prior = preview(source);
  assert.equal(accept(null, prior).status, "blocked");
  assert.equal(accept(source, prior, manual(), [], session({ subject: B })).status, "blocked");
  assert.equal(accept(source, prior, manual(), [], session({ epoch: "epoch-2" })).status, "blocked");
  assert.equal(accept(bound(source.draft, { ownerEpoch: "epoch-3" }), prior, manual(), [],
    session({ epoch: "epoch-3" })).status, "stale"); // A -> B -> A still cannot accept prior preview
  const fresh = bound(source.draft, { revision: "selected-rev-2" });
  assert.equal(accept(fresh, prior, manual(), [], session(), selection({ revision: "selected-rev-2" })).status, "stale");
  const edited = structuredClone(source);
  edited.draft.attributes.colors = ["black"];
  assert.equal(accept(edited, prior).status, "stale"); // even if caller forgot its revision
  const unready = structuredClone(source);
  unready.draft.status = "queued";
  assert.equal(accept(unready, prior).status, "ineligible");
  const forged = structuredClone(prior);
  forged.provenance.ownerSubject = B;
  assert.equal(accept(source, forged).status, "stale");
  assert.equal(accept(source, { ...prior, rawPhoto: "not allowed" }).status, "stale");
});

test("strict manual personal fields reject malformed/unknown category/color/warmth/tags before a wardrobe item escapes", () => {
  const source = bound(), prior = preview(source);
  for (const fields of [
    manual({ category: "other" }), manual({ category: ["top"] }), manual({ color: "unknown" }),
    manual({ color: "unset" }), manual({ color: ["navy"] }), manual({ color: " navy" }),
    manual({ name: "" }), manual({ name: "unknown" }), manual({ name: "x".repeat(121) }),
    manual({ warmth: -0 }), manual({ warmth: 4 }), manual({ warmth: "2" }),
    manual({ warmth: Infinity }), manual({ available: "true" }),
    manual({ styles: Array(1) }), manual({ styles: null }), manual({ styles: ["unknown"] }),
    manual({ styles: ["casual", "Casual"] }), manual({ occasions: [""] }),
    manual({ occasions: ["x\ny"] }), manual({ occasions: [1] }),
    manual({ styles: Array.from({ length: 33 }, (_, i) => `tag-${i}`) }),
    manual({ id: ["personal-1"] }), manual({ id: "" }), manual({ photo_uri: "never-copy" }),
  ]) {
    assert.equal(accept(source, prior, fields).status, "invalid");
  }
  const accessor = manual();
  let reads = 0;
  Object.defineProperty(accessor, "warmth", { enumerable: true, get() { reads++; throw Error("never"); } });
  assert.equal(accept(source, prior, accessor).status, "invalid");
  assert.equal(reads, 0);
  // The user may explicitly confirm empty style/occasion arrays; no invented tags.
  const emptyTags = accept(source, prior, manual({ styles: [], occasions: [] }));
  assert.equal(emptyTags.status, "accepted_preview");
  assert.deepEqual(emptyTags.item.styles, []);
  assert.deepEqual(emptyTags.item.occasions, []);
});

test("new personal ID must not overwrite selected source or occupied wardrobe ID; no array/sparse/duplicate collection", () => {
  const source = bound(), prior = preview(source);
  for (const id of [ITEM, ITEM.toUpperCase(), "existing-1", OTHER.toUpperCase()]) {
    assert.equal(accept(source, prior, manual({ id }), ["existing-1", OTHER]).status, "duplicate_personal_id");
  }
  for (const ids of [null, Array(1), ["same", "same"], [OTHER, OTHER.toUpperCase()], [1]]) {
    assert.equal(accept(source, prior, manual(), ids).status, "invalid");
  }
  assert.equal(accept(source, prior, manual(), ["unrelated"]).status, "accepted_preview");
});

test("accepted local preview is a fresh manual DTO; source, prior and confirmation are never mutated", () => {
  const source = bound(), prior = preview(source);
  const fields = manual();
  const beforeSource = structuredClone(source), beforePrior = structuredClone(prior), beforeFields = structuredClone(fields);
  const result = accept(source, prior, fields);
  assert.equal(result.status, "accepted_preview");
  result.item.styles.push("edited-later");
  result.item.occasions.push("edited-later");
  result.provenance.sourceRevision = "local-copy-change";
  assert.deepEqual(source, beforeSource);
  assert.deepEqual(prior, beforePrior);
  assert.deepEqual(fields, beforeFields);
});

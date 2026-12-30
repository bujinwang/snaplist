/** Execute the real local cadence and category-gap engine; all dates and inputs are synthetic. */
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
const scratch = mkdtempSync(join(tmpdir(), "snaplist-shopping-cadence-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
execFileSync(process.execPath, [
  require.resolve("typescript/bin/tsc"), "src/style/shoppingCadence.ts",
  "--rootDir", "src", "--outDir", scratch, "--module", "commonjs", "--target", "es2020",
  "--strict", "--noUncheckedIndexedAccess", "--skipLibCheck", "--moduleResolution", "node",
], { cwd: mobileRoot, stdio: "pipe" });
const {
  defaultShoppingAlertPreference, optInShoppingCadence, evaluateShoppingCadence,
  acknowledgeShoppingReview, evaluateDueShoppingReview,
} = require(join(scratch, "style/shoppingCadence.js"));
const { recommendShoppingGaps } = require(join(scratch, "style/engine.js"));

const weekly = (anchor = "2026-12-01") => optInShoppingCadence("weekly", anchor);
const monthly = (anchor = "2026-01-31") => optInShoppingCadence("monthly", anchor);
const due = (dueOn, nextOn, overdue = false) => ({ status: "due", dueOn, nextOn, overdue });
const scheduled = (nextOn, reason = "before_first") => ({ status: "scheduled", nextOn, reason });

test("disabled by default: no opt-in, date inference, engine review or acknowledgement", () => {
  const pref = defaultShoppingAlertPreference();
  assert.deepEqual(pref, { cadence: "off" });
  assert.deepEqual(evaluateShoppingCadence(pref, "not a date"), { status: "disabled" });
  const never = new Proxy({}, { get() { throw Error("engine must not run while off"); } });
  assert.deepEqual(evaluateDueShoppingReview(pref, "2026-12-01", never, never, never), { status: "disabled" });
  assert.deepEqual(acknowledgeShoppingReview(pref, "2026-12-01", "2026-12-01", "reviewed"), { status: "disabled" });
  assert.deepEqual(defaultShoppingAlertPreference(), pref);
  assert.notEqual(defaultShoppingAlertPreference(), pref);
});

test("opt-in and explicit date grammar validate rather than normalizing user input", () => {
  for (const value of [undefined, null, ["2026-12-01"], "2026-12-1", " 2026-12-01", "2026-12-01\n",
    "2026-12-01T00:00:00Z", "0000-12-01", "10000-01-01", "2026-00-01", "2026-13-01",
    "2026-06-31", "2026-01-00", "1900-02-29", "2100-02-29", "2025-02-29"]) {
    assert.equal(optInShoppingCadence("weekly", value), null, String(value));
    assert.deepEqual(evaluateShoppingCadence(monthly(), value), { status: "invalid" });
  }
  for (const cadence of [undefined, "", "off", "daily", ["weekly"]]) {
    assert.equal(optInShoppingCadence(cadence, "2026-01-31"), null);
  }
  assert.ok(weekly("2000-02-29"));
  assert.ok(weekly("2024-02-29"));
  assert.ok(weekly("0001-01-01"));
  assert.ok(monthly("9999-12-31"));
});

test("weekly schedule is anchored to an explicitly chosen date, including future opt-in", () => {
  const pref = weekly();
  assert.deepEqual(pref, { cadence: "weekly", firstReviewOn: "2026-12-01", lastAcknowledgement: null });
  assert.deepEqual(evaluateShoppingCadence(pref, "2026-11-30"), scheduled("2026-12-01"));
  assert.deepEqual(evaluateShoppingCadence(pref, "2026-12-01"), due("2026-12-01", "2026-12-08"));
  assert.deepEqual(evaluateShoppingCadence(pref, "2026-12-07"), due("2026-12-01", "2026-12-08", true));
  assert.deepEqual(evaluateShoppingCadence(pref, "2026-12-08"), due("2026-12-08", "2026-12-15"));
  assert.deepEqual(evaluateShoppingCadence(pref, "2027-01-05"), due("2027-01-05", "2027-01-12"));
});

test("weekly counts calendar days through leap-day and Gregorian century boundaries, no DST clock", () => {
  assert.deepEqual(evaluateShoppingCadence(weekly("2024-02-23"), "2024-03-01"), due("2024-03-01", "2024-03-08"));
  assert.deepEqual(evaluateShoppingCadence(weekly("1900-02-24"), "1900-03-03"), due("1900-03-03", "1900-03-10"));
  assert.deepEqual(evaluateShoppingCadence(weekly("2000-02-24"), "2000-03-02"), due("2000-03-02", "2000-03-09"));
  assert.deepEqual(evaluateShoppingCadence(weekly("2026-03-07"), "2026-03-14"), due("2026-03-14", "2026-03-21"));
  assert.deepEqual(evaluateShoppingCadence(weekly("0001-01-01"), "0001-01-08"), due("0001-01-08", "0001-01-15"));
});

test("monthly Jan 31 anchor clamps to actual month length without cumulative drift", () => {
  const pref = monthly();
  assert.deepEqual(evaluateShoppingCadence(pref, "2026-01-30"), scheduled("2026-01-31"));
  assert.deepEqual(evaluateShoppingCadence(pref, "2026-02-27"), due("2026-01-31", "2026-02-28", true));
  assert.deepEqual(evaluateShoppingCadence(pref, "2026-02-28"), due("2026-02-28", "2026-03-31"));
  assert.deepEqual(evaluateShoppingCadence(pref, "2026-03-30"), due("2026-02-28", "2026-03-31", true));
  assert.deepEqual(evaluateShoppingCadence(pref, "2026-03-31"), due("2026-03-31", "2026-04-30"));
  assert.deepEqual(evaluateShoppingCadence(pref, "2026-04-30"), due("2026-04-30", "2026-05-31"));
  assert.deepEqual(evaluateShoppingCadence(pref, "2026-12-31"), due("2026-12-31", "2027-01-31"));
});

test("monthly leap, non-leap century, and shorter month anchors preserve original chosen day", () => {
  assert.deepEqual(evaluateShoppingCadence(monthly("2024-01-30"), "2024-02-29"), due("2024-02-29", "2024-03-30"));
  assert.deepEqual(evaluateShoppingCadence(monthly("2000-01-31"), "2000-02-29"), due("2000-02-29", "2000-03-31"));
  assert.deepEqual(evaluateShoppingCadence(monthly("2100-01-31"), "2100-02-28"), due("2100-02-28", "2100-03-31"));
  assert.deepEqual(evaluateShoppingCadence(monthly("2024-02-29"), "2025-02-28"), due("2025-02-28", "2025-03-29"));
  assert.deepEqual(evaluateShoppingCadence(monthly("2026-04-30"), "2026-05-30"), due("2026-05-30", "2026-06-30"));
});

test("missed review periods coalesce to latest due occurrence; no catch-up burst", () => {
  assert.deepEqual(evaluateShoppingCadence(weekly(), "2027-06-03"), due("2027-06-01", "2027-06-08", true));
  assert.deepEqual(evaluateShoppingCadence(monthly("0001-01-31"), "9999-11-30"), due("9999-11-30", "9999-12-31"));
});

test("upper date bound uses null next occurrence, never wraps or silently invents a date", () => {
  const week = weekly("9999-12-25");
  assert.deepEqual(evaluateShoppingCadence(week, "9999-12-31"), due("9999-12-25", null, true));
  const month = monthly("9999-12-31");
  assert.deepEqual(evaluateShoppingCadence(month, "9999-12-31"), due("9999-12-31", null));
  const result = acknowledgeShoppingReview(month, "9999-12-31", "9999-12-31", "dismissed");
  assert.equal(result.status, "acknowledged");
  assert.deepEqual(evaluateShoppingCadence(result.preference, "9999-12-31"), scheduled(null, "acknowledged"));
});

test("review or dismissal explicitly acknowledges exact period once; result is immutable input-wise", () => {
  for (const decision of ["reviewed", "dismissed"]) {
    const pref = weekly();
    const before = structuredClone(pref);
    const result = acknowledgeShoppingReview(pref, "2026-12-03", "2026-12-01", decision);
    assert.equal(result.status, "acknowledged");
    assert.deepEqual(result.preference.lastAcknowledgement, {
      dueOn: "2026-12-01", acknowledgedOn: "2026-12-03", outcome: decision,
    });
    assert.deepEqual(pref, before);
    for (const date of ["2026-12-03", "2026-12-07"]) {
      assert.deepEqual(evaluateShoppingCadence(result.preference, date), scheduled("2026-12-08", "acknowledged"));
      assert.deepEqual(acknowledgeShoppingReview(result.preference, date, "2026-12-01", decision), { status: "not_due" });
    }
    assert.deepEqual(evaluateShoppingCadence(result.preference, "2026-12-08"), due("2026-12-08", "2026-12-15"));
    assert.deepEqual(evaluateShoppingCadence(result.preference, "2026-12-01"), { status: "invalid" });
  }
});

test("monthly acknowledgement consumes clamped period only and next unacknowledged period can recur", () => {
  const pref = monthly();
  const feb = acknowledgeShoppingReview(pref, "2026-03-01", "2026-02-28", "dismissed");
  assert.equal(feb.status, "acknowledged");
  assert.deepEqual(evaluateShoppingCadence(feb.preference, "2026-03-30"), scheduled("2026-03-31", "acknowledged"));
  assert.deepEqual(evaluateShoppingCadence(feb.preference, "2026-03-31"), due("2026-03-31", "2026-04-30"));
  const apr = acknowledgeShoppingReview(feb.preference, "2026-05-01", "2026-04-30", "reviewed");
  assert.equal(apr.status, "acknowledged");
  assert.deepEqual(evaluateShoppingCadence(apr.preference, "2026-05-30"), scheduled("2026-05-31", "acknowledged"));
});

test("stale or invalid acknowledgement cannot consume current due period or future review", () => {
  const pref = weekly();
  assert.deepEqual(acknowledgeShoppingReview(pref, "2026-12-08", "2026-12-01", "dismissed"), { status: "stale" });
  assert.deepEqual(acknowledgeShoppingReview(pref, "2026-12-08", "2026-12-15", "reviewed"), { status: "stale" });
  assert.deepEqual(acknowledgeShoppingReview(pref, "2026-11-30", "2026-12-01", "reviewed"), { status: "not_due" });
  assert.deepEqual(acknowledgeShoppingReview(pref, "2026-12-08", "2026-12-8", "reviewed"), { status: "invalid" });
  assert.deepEqual(acknowledgeShoppingReview(pref, "invalid", "2026-12-08", "reviewed"), { status: "invalid" });
  assert.deepEqual(acknowledgeShoppingReview(pref, "2026-12-08", "2026-12-08", "auto"), { status: "invalid" });
  assert.deepEqual(pref.lastAcknowledgement, null);
});

test("malformed imported preference and forged acknowledgement are invalid; never infer a schedule", () => {
  const invalid = [
    null, undefined, [], "weekly", { cadence: "weekly" }, { cadence: "off", firstReviewOn: "2026-12-01" },
    { ...weekly(), extra: "secret" }, { ...weekly(), cadence: "daily" }, { ...weekly(), firstReviewOn: "2026-02-29" },
    { ...weekly(), lastAcknowledgement: { dueOn: "2026-12-08", acknowledgedOn: "2026-12-01", outcome: "reviewed" } },
    { ...weekly(), lastAcknowledgement: { dueOn: "2026-12-01", acknowledgedOn: "2026-12-08", outcome: "reviewed" } },
    { ...weekly(), lastAcknowledgement: { dueOn: "2026-12-06", acknowledgedOn: "2026-12-06", outcome: "reviewed" } },
    { ...weekly(), lastAcknowledgement: { dueOn: "2026-11-24", acknowledgedOn: "2026-11-25", outcome: "dismissed" } },
    { ...weekly(), lastAcknowledgement: { dueOn: "2026-12-01", acknowledgedOn: "2026-12-01", outcome: "auto" } },
    { ...weekly(), lastAcknowledgement: { dueOn: "2026-12-01", acknowledgedOn: "2026-12-01", outcome: "reviewed", extra: true } },
  ];
  const getValue = Object.defineProperty({}, "cadence", { enumerable: true, get() { throw Error("must not read accessor"); } });
  for (const pref of [...invalid, getValue]) {
    assert.deepEqual(evaluateShoppingCadence(pref, "2026-12-08"), { status: "invalid" });
  }
});

const style = { preferredColors: ["gray"], preferredStyles: [], avoidColors: [], traditions: [],
  favoriteCreators: [], budgetCad: 125.51 };
const mild = { occasion: "work", activity: "office", temperatureC: 20, precipitation: "none", dressCode: "business" };
const item = (id, category, extra = {}) => ({ id, name: id, category, color: "gray", warmth: 1,
  styles: ["business"], occasions: ["work", "office"], available: true, ...extra });
const clothes = [item("top", "top"), item("bottom", "bottom"), item("shoes", "shoes")];
const missingShoes = clothes.filter((entry) => entry.category !== "shoes");

test("due review recomputes actual current engine gaps, not fictitious products or prices", () => {
  const pref = weekly();
  const result = evaluateDueShoppingReview(pref, "2026-12-04", missingShoes, style, mild);
  assert.equal(result.status, "ready");
  assert.equal(result.dueOn, "2026-12-01");
  assert.equal(result.overdue, true);
  assert.deepEqual(result.gaps, recommendShoppingGaps(missingShoes, style, mild));
  assert.deepEqual(result.gaps.map((g) => g.category), ["shoes"]);
  assert.ok(result.gaps.every((g) => g.compatibleItemIds.every((id) => missingShoes.some((entry) => entry.id === id))));
  assert.ok(result.gaps.reduce((total, g) => total + g.budgetCad, 0) <= style.budgetCad);
  assert.ok(result.gaps.every((g) => /not a product or price recommendation/.test(g.reason)));
  assert.deepEqual(pref.lastAcknowledgement, null); // evaluation is not an acknowledgement
});

test("no gap, no budget, invalid or unqualified inputs do not produce buyable recommendations", () => {
  const cases = [
    [clothes, style, mild],
    [missingShoes, { ...style, budgetCad: 0 }, mild],
    [missingShoes, { ...style, budgetCad: NaN }, mild],
    [missingShoes, { ...style, budgetCad: 0.001 }, mild],
    [missingShoes, style, { ...mild, temperatureC: Infinity }],
    [missingShoes, style, { ...mild, dressCode: "unknown" }],
    [[], style, mild],
  ];
  const pref = weekly();
  for (const [wardrobe, profile, context] of cases) {
    assert.deepEqual(evaluateDueShoppingReview(pref, "2026-12-01", wardrobe, profile, context), {
      status: "no_recommendation", dueOn: "2026-12-01", nextOn: "2026-12-08",
      overdue: false, reason: "no_validated_gap_or_budget",
    });
  }
  // No-gap evaluation does not consume a period; genuine new gap remains available on demand.
  assert.equal(evaluateDueShoppingReview(pref, "2026-12-02", missingShoes, style, mild).status, "ready");
});

test("schedule gating never evaluates wardrobe/profile/context before due or after acknowledgement", () => {
  const never = new Proxy({}, { get() { throw Error("not due must never touch personal inputs"); } });
  const pref = weekly();
  assert.deepEqual(evaluateDueShoppingReview(pref, "2026-11-30", never, never, never), scheduled("2026-12-01"));
  const seen = acknowledgeShoppingReview(pref, "2026-12-01", "2026-12-01", "reviewed");
  assert.equal(seen.status, "acknowledged");
  assert.deepEqual(evaluateDueShoppingReview(seen.preference, "2026-12-03", never, never, never),
    scheduled("2026-12-08", "acknowledged"));
  assert.equal(evaluateDueShoppingReview(seen.preference, "2026-12-08", missingShoes, style, mild).status, "ready");
  assert.deepEqual(evaluateDueShoppingReview(defaultShoppingAlertPreference(), "2026-12-08", never, never, never),
    { status: "disabled" });
});

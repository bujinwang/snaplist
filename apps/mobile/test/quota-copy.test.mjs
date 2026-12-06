/**
 * Plan / limit / usage propagation and paywall copy (`src/lib/quota.ts`) — E6-T4 follow-up.
 *
 * The defect: a 402 carries `error.details = {plan, limit, used}` and `GET /v1/usage` carries
 * `items_included` / `items_remaining`, but the paywall ignored both and always printed "3 free
 * items" (and a fixed Pro 400/$49 line). A Starter or Pro seller was shown the free-tier story.
 *
 * The rules pinned here:
 *   1. both server shapes parse into one `QuotaInfo` (numbers only when the server sent them);
 *   2. copy renders the caller's own limit and never a hardcoded 3;
 *   3. with no usable details the copy names NO number at all;
 *   4. in live mode Upgrade says subscriptions are not live and is disabled (no fake grant);
 *   5. no seller-facing string is a `reason_code`.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url);
const scratch = mkdtempSync(join(tmpdir(), "snaplist-quota-copy-"));

execFileSync(
  process.execPath,
  [
    nodeRequire.resolve("typescript/bin/tsc"),
    join("src", "lib", "quota.ts"),
    "--outDir",
    scratch,
    "--rootDir",
    "src",
    "--module",
    "commonjs",
    "--target",
    "es2020",
    "--skipLibCheck",
    "--esModuleInterop",
    "--moduleResolution",
    "node",
    "--strict",
  ],
  { cwd: mobileRoot, stdio: "pipe" },
);

const quotaLib = nodeRequire(join(scratch, "lib", "quota.js"));
const {
  paywallCopy,
  paywallUpgradeMode,
  planName,
  quotaFromErrorDetails,
  quotaFromUsage,
  quotaSummaryLine,
} = quotaLib;

after(() => rmSync(scratch, { recursive: true, force: true }));

const FORBIDDEN = /reason_code|quota_exceeded|not_implemented|insufficient_data|bad_photo|internal/;

function assertNoReasonCode(text) {
  assert.doesNotMatch(String(text), FORBIDDEN);
}

// ---------------------------------------------------------------------------------------------
// Parsing the two server shapes
// ---------------------------------------------------------------------------------------------

test("a 402's details become the caller's own plan/limit/used", () => {
  assert.deepEqual(quotaFromErrorDetails({ plan: "starter", limit: "100", used: "100" }), {
    plan: "starter",
    limit: 100,
    used: 100,
    remaining: 0,
  });
  // A partial body is still the server's answer; only the fields that exist are rendered.
  assert.deepEqual(quotaFromErrorDetails({ plan: "pro" }), {
    plan: "pro",
    limit: null,
    used: null,
    remaining: null,
  });
});

test("absent, empty or unparseable details yield null instead of invented numbers", () => {
  assert.equal(quotaFromErrorDetails(null), null);
  assert.equal(quotaFromErrorDetails(undefined), null);
  assert.equal(quotaFromErrorDetails({}), null);
  assert.equal(quotaFromErrorDetails({ plan: "platinum", limit: "lots" }), null);
});

test("GET /v1/usage maps items_included / items_used / items_remaining", () => {
  assert.deepEqual(
    quotaFromUsage({
      plan: "free",
      period_start: "2026-12-01T00:00:00Z",
      period_end: "2027-01-01T00:00:00Z",
      items_included: 3,
      items_used: 1,
      items_remaining: 2,
      on_model_included: 0,
      on_model_used: 0,
    }),
    { plan: "free", limit: 3, used: 1, remaining: 2 },
  );
});

// ---------------------------------------------------------------------------------------------
// Copy: the seller's numbers, never "3 free items"
// ---------------------------------------------------------------------------------------------

test("the wall copy renders the server's own limit, not the free-tier 3", () => {
  const copy = paywallCopy(
    "upload_4th",
    { plan: "starter", limit: 100, used: 100, remaining: 0 },
    true,
  );
  assert.match(copy.planLine, /Starter plan/);
  assert.match(copy.planLine, /100/);
  assert.doesNotMatch(copy.body, /\b3\b/);
  assertNoReasonCode(copy.title);
  assertNoReasonCode(copy.body);
  assertNoReasonCode(copy.planLine);
});

test("with no server details the copy names no number at all", () => {
  const copy = paywallCopy("export_limit", null, true);
  assert.doesNotMatch(copy.planLine, /\d/, "no invented limit");
  assert.doesNotMatch(copy.body, /\d/, "no invented limit");
  assertNoReasonCode(copy.title);
  assertNoReasonCode(copy.body);
  assertNoReasonCode(copy.planLine);
});

test("quotaSummaryLine is neutral with no quota and never hardcodes 3", () => {
  assert.doesNotMatch(quotaSummaryLine(null), /\d/);
  assert.match(quotaSummaryLine({ plan: "free", limit: 3, used: 3, remaining: 0 }), /3 of 3/);
  // The 3 here is DATA passed in, not a literal in the copy — a different limit changes it.
  assert.match(quotaSummaryLine({ plan: "pro", limit: 400, used: 10, remaining: 390 }), /400/);
});

// ---------------------------------------------------------------------------------------------
// Upgrade affordance: live mode has no checkout
// ---------------------------------------------------------------------------------------------

test("live mode disables Upgrade and says subscriptions are not live", () => {
  const mode = paywallUpgradeMode(true);
  assert.equal(mode.upgradeEnabled, false);
  assert.match(mode.upgradeLabel, /not live|aren't live/i);
  assertNoReasonCode(mode.upgradeLabel);

  const copy = paywallCopy("on_model", null, true);
  assert.equal(copy.upgradeEnabled, false);
  assertNoReasonCode(copy.body);
});

test("mock mode keeps the demo upgrade funnel", () => {
  const mode = paywallUpgradeMode(false);
  assert.equal(mode.upgradeEnabled, true);
  assert.match(mode.upgradeLabel, /upgrade/i);
});


test("the plan name is the account's own, never a boolean", () => {
  // The shell used to render `isPro ? "Pro" : "Free"`, so a Starter subscriber read "Free".
  assert.equal(planName("free"), "Free");
  assert.equal(planName("starter"), "Starter");
  assert.equal(planName("pro"), "Pro");
  assert.equal(planName(null), null);
});

test("a configured live paywall enables checkout and shows the server quota", () => {
  const copy = paywallCopy("upload_4th", { plan: "free", used: 3, limit: 3, remaining: 0 }, true, true);
  assert.equal(copy.upgradeEnabled, true);
  assert.match(copy.planLine, /3 of 3/);
  assert.doesNotMatch(copy.body, /aren't live/);
});

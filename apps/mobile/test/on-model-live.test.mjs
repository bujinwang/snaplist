/**
 * On-model honesty rules (`src/lib/onModel.ts`) and the real route — E6-T4 follow-up.
 *
 * Two defects:
 *   1. Live mode granted a fake render locally (`mock://` URL + `ready`) while the server route
 *      is 402 (plan) / 501 (not implemented). The seller was told an image exists.
 *   2. A draft persisted from that era can still carry `ready` + `mock://`; selecting it in
 *      live mode must not paint a fake ready slot.
 *
 * Also pins `POST /v1/items/{id}/on-model` on the API client, mirroring
 * `apps/api/routers/items.py`.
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
const scratch = mkdtempSync(join(tmpdir(), "snaplist-on-model-live-"));

execFileSync(
  process.execPath,
  [
    nodeRequire.resolve("typescript/bin/tsc"),
    join("src", "lib", "apiCore.ts"),
    join("src", "lib", "onModel.ts"),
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

const core = nodeRequire(join(scratch, "lib", "apiCore.js"));
const onModel = nodeRequire(join(scratch, "lib", "onModel.js"));

const { ApiError, createApiClient } = core;
const { isMockOnModelUrl, onModelFailureMessage, visibleOnModelState } = onModel;

after(() => rmSync(scratch, { recursive: true, force: true }));

const FORBIDDEN = /reason_code|not_implemented|vton_rejected|FASHN|quota_exceeded/;

test("live mode never paints ready for a mock:// render", () => {
  assert.equal(isMockOnModelUrl("mock://onmodel/item-1/studio_a"), true);
  assert.equal(isMockOnModelUrl("https://cdn.example.com/render.png"), false);

  assert.equal(
    visibleOnModelState("ready", ["mock://onmodel/item-1/studio_a"], true),
    "not_requested",
    "a simulated URL is not a render",
  );
  assert.equal(
    visibleOnModelState("ready", ["https://cdn.example.com/render.png"], true),
    "ready",
    "a real URL may render ready",
  );
  assert.equal(
    visibleOnModelState("ready", ["mock://onmodel/item-1/studio_a"], false),
    "ready",
    "mock mode is unchanged",
  );
  // Non-terminal states pass through untouched in both modes.
  assert.equal(visibleOnModelState("rendering", [], true), "rendering");
  assert.equal(visibleOnModelState("not_requested", [], true), "not_requested");
});

test("501 from the real route becomes seller-facing 'not available yet' copy", () => {
  const message = onModelFailureMessage(
    new ApiError(
      501,
      "not_implemented",
      "needs packages.vision.vton (E4-T1) and FASHN_API_KEY",
    ),
  );
  assert.match(message, /not available yet/i);
  assert.match(message, /nothing was charged/i);
  assert.doesNotMatch(message, FORBIDDEN);
  // The server's provider/implementation detail must not reach a seller.
  assert.doesNotMatch(message, /FASHN|packages\.vision/);
});

test("402 plan_required from the real route also becomes 'not available yet'", () => {
  const message = onModelFailureMessage(
    new ApiError(402, "quota_exceeded", "On-model rendering is a Pro feature.", {
      details: { reason: "plan_required", required_plan: "pro", current_plan: "free" },
    }),
  );
  assert.match(message, /not available yet/i);
  assert.doesNotMatch(message, FORBIDDEN);
});

test("other on-model failures get neutral copy that never names a reason_code", () => {
  const transport = onModelFailureMessage(
    new ApiError(0, "internal", "Network request failed: offline"),
  );
  assert.match(transport, /couldn't reach the server/i);
  assert.doesNotMatch(transport, FORBIDDEN);

  const unexpected = onModelFailureMessage(new Error("boom"));
  assert.match(unexpected, /nothing was charged/i);
  assert.doesNotMatch(unexpected, FORBIDDEN);
});

// ---------------------------------------------------------------------------------------------
// The API client method mirrors apps/api/routers/items.py
// ---------------------------------------------------------------------------------------------

function responseOf({ status = 200, body = "" } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function headerValue(headers, name) {
  const found = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
  return found === undefined ? undefined : headers[found];
}

test("requestOnModel POSTs /v1/items/{id}/on-model with auth and no body", async () => {
  const calls = [];
  const api = createApiClient({
    baseUrl: "https://api.example.com/",
    getAuth: () => ({ accessToken: "token", userId: null }),
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, init });
      return responseOf({ status: 202, body: { item_id: "i", job_id: "j", state: "queued" } });
    },
  });

  const result = await api.requestOnModel("11111111-1111-4111-8111-111111111111");

  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(
    url,
    "https://api.example.com/v1/items/11111111-1111-4111-8111-111111111111/on-model",
  );
  assert.equal(init.method, "POST");
  assert.equal(headerValue(init.headers, "authorization"), "Bearer token");
  assert.equal(init.body, undefined);
  assert.equal(result.state, "queued");
});

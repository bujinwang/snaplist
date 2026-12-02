/**
 * Analytics must authenticate in live mode (E6-T3 step 1).
 *
 * `POST /v1/events` is guarded by `current_caller` like every other `/v1` route. Before this
 * milestone the emitter sent no auth headers at all, so every live event was a 401 and the
 * funnel silently lost the event. This test runs the REAL compiled `analytics.ts` against a
 * mocked `fetch` and asserts:
 *
 *   - the request carries the same auth header the API client would use (`Authorization` for a
 *     Supabase session, `X-SnapList-User-Id` otherwise);
 *   - the event payload itself is unchanged (name + fields are the frozen vocabulary).
 *
 * The compiled module pulls in `expo-constants` (config), `react-native` (Platform) and
 * `expo-file-system` (the upload module, loaded but unused here); scratch doubles stand in for
 * those modules so no native code is involved.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url);
const scratch = mkdtempSync(join(tmpdir(), "snaplist-analytics-auth-"));

execFileSync(
  process.execPath,
  [
    nodeRequire.resolve("typescript/bin/tsc"),
    join("src", "lib", "analytics.ts"),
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
  ],
  { cwd: mobileRoot, stdio: "pipe" },
);

function writeDouble(name, source) {
  const dir = join(scratch, "node_modules", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name, version: "0.0.0-test", main: "index.js" })}\n`,
  );
  writeFileSync(join(dir, "index.js"), source);
}

writeDouble(
  "expo-constants",
  "module.exports = { expoConfig: { version: '1.2.3', extra: { apiBase: 'https://api.test.example/' } } };\n",
);
writeDouble("react-native", "module.exports = { Platform: { OS: 'ios' } };\n");
writeDouble("expo-file-system", "module.exports = {};\n");

const api = nodeRequire(join(scratch, "lib", "api.js"));
const analytics = nodeRequire(join(scratch, "lib", "analytics.js"));

function responseOf() {
  return {
    ok: true,
    status: 202,
    headers: { get: () => null },
    text: async () => "",
  };
}

function recordingFetch() {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return responseOf();
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function headerValue(headers, name) {
  const found = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
  return found === undefined ? undefined : headers[found];
}

const originalFetch = globalThis.fetch;

after(() => {
  globalThis.fetch = originalFetch;
  rmSync(scratch, { recursive: true, force: true });
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("live events carry Bearer auth and the payload is unchanged", async () => {
  api.configureApiAuth({
    getAccessToken: async () => "access-token",
    getUserId: () => "user-id",
  });
  analytics.configureAnalytics({ subject: "usr_user-id", sessionId: "session-1" });

  const fetchImpl = recordingFetch();
  globalThis.fetch = fetchImpl;

  analytics.track("upload_started", {
    item_id: "11111111-1111-4111-8111-111111111111",
    source: "camera",
    capture_mode: "single",
  });
  await tick();

  assert.equal(fetchImpl.calls.length, 1);
  const [{ url, init }] = fetchImpl.calls;
  // The trailing slash in API_BASE must not become `//v1/events`.
  assert.equal(url, "https://api.test.example/v1/events");
  assert.equal(headerValue(init.headers, "authorization"), "Bearer access-token");
  assert.equal(headerValue(init.headers, "x-snaplist-user-id"), undefined);

  const payload = JSON.parse(init.body);
  assert.equal(payload.event, "upload_started");
  assert.equal(payload.item_id, "11111111-1111-4111-8111-111111111111");
  assert.equal(payload.source, "camera");
  assert.equal(payload.capture_mode, "single");
  assert.equal(payload.subject, "usr_user-id");
  assert.equal(payload.app_version, "1.2.3");
  assert.equal(payload.platform, "ios");
  assert.equal(typeof payload.event_id, "string");
  assert.equal(typeof payload.client_ts, "string");
});

test("without a Supabase token the local-dev header is attached", async () => {
  api.configureApiAuth({
    getAccessToken: async () => null,
    getUserId: () => "anon-user-id",
  });
  analytics.configureAnalytics({ subject: "anon_anon-user-id", sessionId: "session-2" });

  const fetchImpl = recordingFetch();
  globalThis.fetch = fetchImpl;

  analytics.track("paywall_impression", {
    paywall_variant: "a",
    trigger: "upload_4th",
    plan_offered: "pro",
  });
  await tick();

  assert.equal(fetchImpl.calls.length, 1);
  const [{ url, init }] = fetchImpl.calls;
  assert.equal(url, "https://api.test.example/v1/events");
  assert.equal(headerValue(init.headers, "x-snaplist-user-id"), "anon-user-id");
  assert.equal(headerValue(init.headers, "authorization"), undefined);
  assert.equal(JSON.parse(init.body).event, "paywall_impression");
});

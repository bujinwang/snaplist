/**
 * Live export + server-assigned paywall variant (E6-T4).
 *
 * The rules pinned here are the ones a wrong implementation silently breaks:
 *
 *   1. `POST /v1/exports` carries `{marketplace, item_ids}` and the same auth header as every
 *      other `/v1` call (`Authorization` with a session, `X-SnapList-User-Id` without).
 *   2. `GET /v1/paywall/variant` is read with auth and its `{variant}` is used verbatim; a failed
 *      or malformed read yields no variant (the caller emits no impression), never a guess.
 *   3. `export_clicked` fires on the attempt, BEFORE the request; `export_delivered` fires ONLY
 *      when a non-empty file came back. A 422, a 402, a transport failure, or a 200 with an
 *      empty CSV all emit `export_clicked` alone — that gap is the export-failure rate
 *      (docs/CONTRACTS.md §7, "attempt is not success").
 *   4. `hasApi` (the mock-vs-live switch) is true exactly when `API_BASE` is non-empty.
 *
 * `fetch` is mocked locally; nothing here touches the network. `apiCore.ts` / `exportFlow.ts`
 * have no Expo imports, so they compile with the repo's own `typescript` and require directly.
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

const scratch = mkdtempSync(join(tmpdir(), "snaplist-export-live-"));

execFileSync(
  process.execPath,
  [
    nodeRequire.resolve("typescript/bin/tsc"),
    join("src", "lib", "apiCore.ts"),
    join("src", "lib", "exportFlow.ts"),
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
    // Mirror the app's tsconfig (`strict: true`). Without strictNullChecks a boolean
    // discriminant does not narrow a union, and the compile would disagree with `tsc --noEmit`.
    "--strict",
  ],
  { cwd: mobileRoot, stdio: "pipe" },
);

const core = nodeRequire(join(scratch, "lib", "apiCore.js"));
const flow = nodeRequire(join(scratch, "lib", "exportFlow.js"));

const { ApiError, createApiClient } = core;
const {
  describeExport,
  readPaywallVariant,
  runLiveExport,
  utf8ByteLength,
} = flow;

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// Helpers (no network)
// ---------------------------------------------------------------------------------------------

function responseOf({ status = 200, body = "", headers = {} } = {}) {
  const lower = {};
  for (const [key, value] of Object.entries(headers)) lower[key.toLowerCase()] = value;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lower[String(name).toLowerCase()] ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function recordingFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return handler(url, init, calls.length);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function headerValue(headers, name) {
  const found = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
  return found === undefined ? undefined : headers[found];
}

const CREDS = { accessToken: "access-token", userId: "user-id" };

function clientWith(fetchImpl, overrides = {}) {
  return createApiClient({
    baseUrl: "https://api.example.com/",
    getAuth: () => CREDS,
    fetchImpl,
    ...overrides,
  });
}

const ITEM_ID = "11111111-1111-4111-8111-111111111111";

function sinkRecorder() {
  const events = [];
  const sink = {
    clicked: (fields) => events.push({ event: "export_clicked", ...fields }),
    delivered: (fields) => events.push({ event: "export_delivered", ...fields }),
  };
  return { events, sink };
}

function batch(overrides = {}) {
  return {
    csv: "header\nrow",
    requires_manual_columns: [],
    exported: [{ item_id: ITEM_ID, row_index: 0 }],
    refused: [],
    warnings: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------
// Wire shape: POST /v1/exports
// ---------------------------------------------------------------------------------------------

test("createExport posts the frozen ExportRequest body with auth", async () => {
  const body = batch();
  const fetchImpl = recordingFetch(() => responseOf({ status: 200, body }));
  const api = clientWith(fetchImpl);

  const result = await api.createExport({ marketplace: "ebay", item_ids: [ITEM_ID] });

  assert.deepEqual(result, body);
  assert.equal(fetchImpl.calls.length, 1);
  const [{ url, init }] = fetchImpl.calls;
  assert.equal(url, "https://api.example.com/v1/exports");
  assert.equal(init.method, "POST");
  assert.equal(headerValue(init.headers, "content-type"), "application/json");
  assert.equal(headerValue(init.headers, "authorization"), "Bearer access-token");
  // Exactly the frozen model's two keys — extra="forbid" on the server.
  assert.deepEqual(JSON.parse(init.body), { marketplace: "ebay", item_ids: [ITEM_ID] });
});

test("createExport sends the local-dev header when there is no token", async () => {
  const fetchImpl = recordingFetch(() => responseOf({ body: batch() }));
  const api = clientWith(fetchImpl, {
    getAuth: () => ({ accessToken: null, userId: "uid-1" }),
  });

  await api.createExport({ marketplace: "vinted", item_ids: [ITEM_ID] });

  const [{ init }] = fetchImpl.calls;
  assert.equal(headerValue(init.headers, "x-snaplist-user-id"), "uid-1");
  assert.equal(headerValue(init.headers, "authorization"), undefined);
});

// ---------------------------------------------------------------------------------------------
// Wire shape: GET /v1/paywall/variant
// ---------------------------------------------------------------------------------------------

test("getPaywallVariant reads the route with auth and returns the server variant", async () => {
  const fetchImpl = recordingFetch(() => responseOf({ body: { variant: "c" } }));
  const api = clientWith(fetchImpl);

  const result = await api.getPaywallVariant();

  assert.deepEqual(result, { variant: "c" });
  const [{ url, init }] = fetchImpl.calls;
  assert.equal(url, "https://api.example.com/v1/paywall/variant");
  assert.equal(init.method, "GET");
  assert.equal(headerValue(init.headers, "authorization"), "Bearer access-token");
  // A read carries no body.
  assert.equal(init.body, undefined);
});

test("readPaywallVariant returns the server variant on success", async () => {
  const read = await readPaywallVariant({ getPaywallVariant: async () => ({ variant: "b" }) });
  assert.deepEqual(read, { ok: true, variant: "b" });
});

test("readPaywallVariant never invents a variant on failure or a malformed body", async () => {
  const rejected = await readPaywallVariant({
    getPaywallVariant: async () => {
      throw new ApiError(503, "internal", "unavailable");
    },
  });
  assert.deepEqual(rejected, { ok: false });

  const malformed = await readPaywallVariant({
    getPaywallVariant: async () => ({ variant: "d" }),
  });
  assert.deepEqual(malformed, { ok: false });
});

// ---------------------------------------------------------------------------------------------
// Byte length (export_delivered.bytes)
// ---------------------------------------------------------------------------------------------

test("utf8ByteLength counts ASCII, 2-byte, 3-byte and surrogate-pair characters", () => {
  assert.equal(utf8ByteLength(""), 0);
  assert.equal(utf8ByteLength("abc"), 3);
  assert.equal(utf8ByteLength("é"), 2); // U+00E9
  assert.equal(utf8ByteLength("€"), 3); // U+20AC
  assert.equal(utf8ByteLength("👕"), 4); // U+1F455, a surrogate pair
  assert.equal(utf8ByteLength("a👕b"), 6);
});

// ---------------------------------------------------------------------------------------------
// The attempt-vs-success rule
// ---------------------------------------------------------------------------------------------

test("a successful export emits export_clicked then export_delivered", async () => {
  const { events, sink } = sinkRecorder();
  const client = {
    createExport: async (input) => {
      assert.deepEqual(input, { marketplace: "ebay", item_ids: [ITEM_ID] });
      return batch({ csv: "h\nr1\nr2", exported: [
        { item_id: ITEM_ID, row_index: 0 },
        { item_id: ITEM_ID, row_index: 1 },
      ] });
    },
  };

  const result = await runLiveExport({
    client,
    itemId: ITEM_ID,
    marketplace: "ebay",
    sink,
    now: () => 1000,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(events.map((e) => e.event), ["export_clicked", "export_delivered"]);

  const [clicked, delivered] = events;
  assert.equal(clicked.item_id, ITEM_ID);
  assert.equal(clicked.marketplace, "ebay");
  assert.equal(clicked.row_count, 1);
  assert.ok(clicked.export_latency_ms >= 0);

  assert.equal(delivered.item_id, ITEM_ID);
  assert.equal(delivered.marketplace, "ebay");
  // row_count is the file's data rows, not the requested count.
  assert.equal(delivered.row_count, 2);
  assert.equal(delivered.bytes, utf8ByteLength("h\nr1\nr2"));
  assert.ok(delivered.delivery_latency_ms >= 0);
});

test("a rejected export emits export_clicked only", async () => {
  const { events, sink } = sinkRecorder();
  const client = {
    createExport: async () => {
      throw new ApiError(422, "invalid_request", "No row could be exported.", {
        details: { reason: "insufficient_data", missing_fields: "category" },
      });
    },
  };

  const result = await runLiveExport({ client, itemId: ITEM_ID, marketplace: "poshmark", sink });

  assert.equal(result.ok, false);
  assert.equal(result.quotaExceeded, false);
  // The 422 names the blocking fields in `details`; the copy says which to fill.
  assert.match(result.message, /missing details the marketplace needs: category/);
  assert.deepEqual(events.map((e) => e.event), ["export_clicked"]);
});

test("a 422 without missing_fields falls back to the server message", async () => {
  const { sink } = sinkRecorder();
  const client = {
    createExport: async () => {
      throw new ApiError(422, "invalid_request", "No row could be exported.");
    },
  };
  const result = await runLiveExport({ client, itemId: ITEM_ID, marketplace: "ebay", sink });
  assert.equal(result.ok, false);
  assert.match(result.message, /No row could be exported/);
});

test("a 402 export reports the quota wall and emits export_clicked only", async () => {
  const { events, sink } = sinkRecorder();
  const client = {
    createExport: async () => {
      throw new ApiError(402, "quota_exceeded", "Free plan allows 3 exports.");
    },
  };

  const result = await runLiveExport({ client, itemId: ITEM_ID, marketplace: "ebay", sink });

  assert.equal(result.ok, false);
  assert.equal(result.quotaExceeded, true);
  assert.match(result.message, /free export limit/i);
  assert.deepEqual(events.map((e) => e.event), ["export_clicked"]);
});

test("a transport failure emits export_clicked only and says so", async () => {
  const { events, sink } = sinkRecorder();
  const client = {
    createExport: async () => {
      throw new ApiError(0, "internal", "Network request failed: connection reset");
    },
  };

  const result = await runLiveExport({ client, itemId: ITEM_ID, marketplace: "ebay", sink });

  assert.equal(result.ok, false);
  assert.match(result.message, /couldn't reach the server/i);
  assert.deepEqual(events.map((e) => e.event), ["export_clicked"]);
});

test("a 200 with an empty CSV is not a delivered file", async () => {
  const { events, sink } = sinkRecorder();
  const client = { createExport: async () => batch({ csv: "", exported: [] }) };

  const result = await runLiveExport({ client, itemId: ITEM_ID, marketplace: "ebay", sink });

  assert.equal(result.ok, false);
  assert.deepEqual(events.map((e) => e.event), ["export_clicked"]);
  // describeExport agrees when called directly.
  assert.equal(describeExport(batch({ csv: "" })).ok, false);
});

// ---------------------------------------------------------------------------------------------
// Mock-vs-live switch: `hasApi` is true exactly when API_BASE is set
// ---------------------------------------------------------------------------------------------

/**
 * Compile `env.ts` against a stub `expo-constants` and return `hasApi`.
 *
 * Two separate scratch dirs, because the module reads config at require time and Node caches a
 * module per resolved path; a fresh dir per apiBase is the honest way to re-evaluate it.
 */
function hasApiWith(apiBase) {
  const dir = mkdtempSync(join(tmpdir(), "snaplist-env-"));
  execFileSync(
    process.execPath,
    [
      nodeRequire.resolve("typescript/bin/tsc"),
      join("src", "lib", "env.ts"),
      "--outDir",
      dir,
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
  const doubleDir = join(dir, "node_modules", "expo-constants");
  mkdirSync(doubleDir, { recursive: true });
  writeFileSync(
    join(doubleDir, "package.json"),
    `${JSON.stringify({ name: "expo-constants", version: "0.0.0-test", main: "index.js" })}\n`,
  );
  writeFileSync(
    join(doubleDir, "index.js"),
    `module.exports = { expoConfig: { version: "1.0.0", extra: { apiBase: ${JSON.stringify(apiBase)} } } };\n`,
  );
  const env = nodeRequire(join(dir, "lib", "env.js"));
  return { hasApi: env.hasApi, apiBase: env.config.apiBase, dir };
}

test("hasApi is the mock-vs-live switch and follows API_BASE", () => {
  const live = hasApiWith("https://api.example.com/");
  try {
    assert.equal(live.hasApi, true, "a set API_BASE means live mode");
    assert.equal(live.apiBase, "https://api.example.com/");
  } finally {
    rmSync(live.dir, { recursive: true, force: true });
  }

  const mock = hasApiWith("");
  try {
    assert.equal(mock.hasApi, false, "an empty API_BASE means mock mode");
  } finally {
    rmSync(mock.dir, { recursive: true, force: true });
  }
});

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
 *      when a validated single-item file came back. A 422, a 402, a transport failure, or a 200 with an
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
    join("src", "lib", "delivery.ts"),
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

// Compile the real shared CSV writer independently; no copied writer or
// provider call. Its output is the backend's serialization format.
execFileSync(
  process.execPath,
  [
    nodeRequire.resolve("typescript/bin/tsc"),
    join(mobileRoot, "..", "..", "packages", "shared", "src", "csv.ts"),
    "--outDir", join(scratch, "shared-csv"),
    "--module", "commonjs",
    "--target", "es2020",
    "--skipLibCheck",
    "--strict",
  ],
  { cwd: mobileRoot, stdio: "pipe" },
);
const { writeCsv } = nodeRequire(join(scratch, "shared-csv", "csv.js"));

const core = nodeRequire(join(scratch, "lib", "apiCore.js"));
const flow = nodeRequire(join(scratch, "lib", "exportFlow.js"));
const deliveryLib = nodeRequire(join(scratch, "lib", "delivery.js"));

const { ApiError, createApiClient } = core;
const {
  describeExport,
  readPaywallVariant,
  runLiveExport,
  utf8ByteLength,
} = flow;
const { copyToClipboard, deliveryNotSavedMessage } = deliveryLib;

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

/**
 * An injectable delivery action that records the hand-off. The export flow must not emit
 * `export_delivered` until this resolves as `delivered`.
 */
function delivering(status = "delivered", message) {
  const calls = [];
  return {
    calls,
    delivery: {
      deliver: async (input) => {
        calls.push(input);
        return { status, ...(message ? { message } : {}) };
      },
    },
  };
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
      return batch({ csv: "h\nr1" });
    },
  };

  const { delivery, calls } = delivering();

  const result = await runLiveExport({
    client,
    itemId: ITEM_ID,
    marketplace: "ebay",
    sink,
    delivery,
    now: () => 1000,
  });

  assert.equal(result.ok, true);
  // The file was handed over (the injected action ran) before `delivered` could fire.
  assert.equal(calls.length, 1);
  assert.match(calls[0].title, /ebay/i);
  assert.equal(calls[0].csv, "h\nr1");
  assert.deepEqual(events.map((e) => e.event), ["export_clicked", "export_delivered"]);

  const [clicked, delivered] = events;
  assert.equal(clicked.item_id, ITEM_ID);
  assert.equal(clicked.marketplace, "ebay");
  assert.equal(clicked.row_count, 1);
  assert.ok(clicked.export_latency_ms >= 0);

  assert.equal(delivered.item_id, ITEM_ID);
  assert.equal(delivered.marketplace, "ebay");
  // The response metadata and logical CSV row count both reconcile to one.
  assert.equal(delivered.row_count, 1);
  assert.equal(delivered.bytes, utf8ByteLength("h\nr1"));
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

  const result = await runLiveExport({
    client,
    itemId: ITEM_ID,
    marketplace: "poshmark",
    sink,
    delivery: delivering().delivery,
  });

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
  const result = await runLiveExport({
    client,
    itemId: ITEM_ID,
    marketplace: "ebay",
    sink,
    delivery: delivering().delivery,
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /No row could be exported/);
});

test("a 402 export reports the quota wall and emits export_clicked only", async () => {
  const { events, sink } = sinkRecorder();
  const client = {
    createExport: async () => {
      throw new ApiError(402, "quota_exceeded", "Starter plan allows 100 items per month.", {
        details: { plan: "starter", limit: "100", used: "100" },
      });
    },
  };

  const result = await runLiveExport({
    client,
    itemId: ITEM_ID,
    marketplace: "ebay",
    sink,
    delivery: delivering().delivery,
  });

  assert.equal(result.ok, false);
  assert.equal(result.quotaExceeded, true);
  assert.match(result.message, /free export limit/i);
  // The 402's own details are propagated (fix 6) instead of being dropped.
  assert.deepEqual(result.quota, {
    plan: "starter",
    limit: 100,
    used: 100,
    remaining: 0,
  });
  assert.deepEqual(events.map((e) => e.event), ["export_clicked"]);
});

test("a transport failure emits export_clicked only and says so", async () => {
  const { events, sink } = sinkRecorder();
  const client = {
    createExport: async () => {
      throw new ApiError(0, "internal", "Network request failed: connection reset");
    },
  };

  const result = await runLiveExport({
    client,
    itemId: ITEM_ID,
    marketplace: "ebay",
    sink,
    delivery: delivering().delivery,
  });

  assert.equal(result.ok, false);
  assert.match(result.message, /couldn't reach the server/i);
  assert.deepEqual(events.map((e) => e.event), ["export_clicked"]);
});

test("a 200 with an empty CSV is not a delivered file", async () => {
  const { events, sink } = sinkRecorder();
  const client = { createExport: async () => batch({ csv: "", exported: [] }) };

  const { delivery, calls } = delivering();
  const result = await runLiveExport({
    client,
    itemId: ITEM_ID,
    marketplace: "ebay",
    sink,
    delivery,
  });

  assert.equal(result.ok, false);
  // No file was produced, so nothing was handed over.
  assert.equal(calls.length, 0);
  assert.deepEqual(events.map((e) => e.event), ["export_clicked"]);
  // describeExport agrees when called directly.
  assert.equal(describeExport(batch({ csv: "" }), ITEM_ID).ok, false);
});

// ---------------------------------------------------------------------------------------------
// Delivery: a server JSON body is not a file the seller can take
// ---------------------------------------------------------------------------------------------

test("a dismissed share emits export_clicked only and never claims the file was saved", async () => {
  const { events, sink } = sinkRecorder();
  const client = { createExport: async () => batch({ csv: "h\nr" }) };
  const { delivery, calls } = delivering("cancelled", "Sharing was cancelled, so the file was not saved.");

  const result = await runLiveExport({
    client,
    itemId: ITEM_ID,
    marketplace: "ebay",
    sink,
    delivery,
  });

  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(calls.length, 1, "the share sheet was actually opened");
  assert.match(result.message, /not saved/i);
  // The server produced bytes, but the seller did not get them.
  assert.equal(result.fileProduced.bytes, utf8ByteLength("h\nr"));
  assert.deepEqual(events.map((e) => e.event), ["export_clicked"]);
});

test("a failed delivery emits export_clicked only and says nothing was saved", async () => {
  const { events, sink } = sinkRecorder();
  const client = { createExport: async () => batch({ csv: "h\nr" }) };
  const { delivery } = delivering("failed");

  const result = await runLiveExport({
    client,
    itemId: ITEM_ID,
    marketplace: "vinted",
    sink,
    delivery,
  });

  assert.equal(result.ok, false);
  assert.equal(result.cancelled, false);
  assert.match(result.message, /nothing was saved/i);
  assert.deepEqual(events.map((e) => e.event), ["export_clicked"]);
});

test("export_delivered fires only after the delivery action resolves as delivered", async () => {
  const order = [];
  const sink = {
    clicked: () => order.push("export_clicked"),
    delivered: () => order.push("export_delivered"),
  };
  const delivery = {
    deliver: async () => {
      order.push("delivery");
      return { status: "delivered" };
    },
  };
  const client = { createExport: async () => batch({ csv: "h\nr" }) };

  const result = await runLiveExport({
    client,
    itemId: ITEM_ID,
    marketplace: "ebay",
    sink,
    delivery,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(order, ["export_clicked", "delivery", "export_delivered"]);
});

test("the web clipboard fallback is delivered only when writeText actually succeeds", async () => {
  let written = null;
  const ok = await copyToClipboard("a,b\n1,2", {
    writeText: async (text) => {
      written = text;
    },
  });
  assert.deepEqual(ok, { status: "delivered" });
  assert.equal(written, "a,b\n1,2");

  const denied = await copyToClipboard("a,b", {
    writeText: async () => {
      throw new Error("NotAllowedError");
    },
  });
  assert.equal(denied.status, "failed");
  assert.match(denied.message, /select it above|select the csv above/i);

  // No clipboard at all (insecure origin / older browser) is a failure, never a fake copy.
  assert.equal((await copyToClipboard("a,b", null)).status, "failed");
  assert.equal((await copyToClipboard("a,b", undefined)).status, "failed");
});

test("delivery copy never renders a reason_code", () => {
  for (const status of ["cancelled", "failed", "delivered"]) {
    assert.doesNotMatch(
      deliveryNotSavedMessage(status),
      /reason_code|insufficient_data|quota_exceeded|not_implemented|internal/,
    );
  }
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

test("checkout sends the selected plan and return URLs with auth and an attempt key", async () => {
  const session = { session_id: "cs_test_123", checkout_url: "https://checkout.stripe.com/c/test" };
  const transport = recordingFetch(() => responseOf({ body: session }));
  const body = { plan: "pro", success_url: "https://example.test/ok", cancel_url: "https://example.test/cancel" };
  assert.deepEqual(await clientWith(transport).createCheckout(body, "attempt-1"), session);
  const [{ url, init }] = transport.calls;
  assert.equal(url, "https://api.example.com/v1/checkout");
  assert.equal(init.method, "POST");
  assert.deepEqual(JSON.parse(init.body), body);
  assert.equal(headerValue(init.headers, "authorization"), "Bearer access-token");
  assert.equal(headerValue(init.headers, "idempotency-key"), "attempt-1");
});

test("leaving Export during pending server request suppresses delivery and stale success", async () => {
  let active = true;
  let resolveBatch;
  const pending = new Promise(resolve => { resolveBatch = resolve; });
  const { events, sink } = sinkRecorder();
  const { delivery, calls } = delivering();
  const run = runLiveExport({
    client: { createExport: () => pending }, itemId: ITEM_ID, marketplace: "ebay",
    sink, delivery, isCurrent: () => active,
  });
  active = false; // route departure or changed garment
  resolveBatch(batch());
  const result = await run;
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.fileProduced, undefined);
  assert.equal(calls.length, 0);
  assert.deepEqual(events.map(e => e.event), ["export_clicked"]);
});

test("invalidation while native share/clipboard is in flight never claims stale delivery", async () => {
  let active = true;
  let resolveDelivery;
  let enteredDelivery;
  const started = new Promise(resolve => { enteredDelivery = resolve; });
  const pending = new Promise(resolve => { resolveDelivery = resolve; });
  const { events, sink } = sinkRecorder();
  const run = runLiveExport({
    client: { createExport: async () => batch() }, itemId: ITEM_ID, marketplace: "ebay", sink,
    delivery: { deliver: () => { enteredDelivery(); return pending; } },
    isCurrent: () => active,
  });
  await started;
  active = false;
  resolveDelivery({ status: "delivered" });
  const result = await run;
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.match(result.message, /already started/);
  assert.equal(result.fileProduced, undefined);
  assert.deepEqual(events.map(e => e.event), ["export_clicked"]);
});

test("an abandoned quota failure does not surface a stale limit wall", async () => {
  let active = true;
  let rejectBatch;
  const pending = new Promise((_, reject) => { rejectBatch = reject; });
  const { events, sink } = sinkRecorder();
  const { delivery, calls } = delivering();
  const run = runLiveExport({
    client: { createExport: () => pending }, itemId: ITEM_ID, marketplace: "ebay",
    sink, delivery, isCurrent: () => active,
  });
  active = false;
  rejectBatch(new ApiError(402, "quota_exceeded", "Synthetic obsolete quota failure"));
  const result = await run;
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.quotaExceeded, false);
  assert.equal(calls.length, 0);
  assert.deepEqual(events.map(e => e.event), ["export_clicked"]);
});

test("already invalid export intent makes no server call, no delivery and no event", async () => {
  const { events, sink } = sinkRecorder();
  const { delivery, calls } = delivering();
  let serverCalls = 0;
  const result = await runLiveExport({
    client: { createExport: async () => { serverCalls++; return batch(); } },
    itemId: ITEM_ID, marketplace: "ebay", sink, delivery, isCurrent: () => false,
  });
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(serverCalls, 0);
  assert.equal(calls.length, 0);
  assert.deepEqual(events, []);
});

// ---------------------------------------------------------------------------------------------
// Single-item response integrity: runtime metadata + logical CSV records.
// No live exports. Fixtures are fictional strings, not marketplace files.
// ---------------------------------------------------------------------------------------------

test("one validated item can contain quoted commas, doubled quotes and multiline description", async () => {
  const csv = 'Title,Description,Optional\r\n"Blue, cotton","Line one\nLine ""two""\r\nLine three",\r\n';
  const valid = batch({ csv, requires_manual_columns: ["optional"], warnings: ["manual review"] });
  const { events, sink } = sinkRecorder();
  const { delivery, calls } = delivering();
  const result = await runLiveExport({
    client: { createExport: async () => valid }, itemId: ITEM_ID, marketplace: "ebay", sink, delivery,
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].csv, csv, "valid original bytes are not reconstructed or normalized");
  assert.equal(result.delivered.row_count, 1);
  assert.equal(result.delivered.bytes, utf8ByteLength(csv));
  assert.deepEqual(result.delivered.requires_manual_columns, ["optional"]);
  assert.deepEqual(result.delivered.warnings, ["manual review"]);
  assert.deepEqual(events.map(e => e.event), ["export_clicked", "export_delivered"]);
  assert.equal(events[1].row_count, 1);
});

test("structural CSV guard accepts quoted header, trailing empty field, CRLF and LF termination", () => {
  for (const csv of [
    '"Title",Description\r\nBlue,""\r\n',
    '"Title, label",Description\nBlue,\n',
    'Title,Description\r\nBlue,',
    'Title,Description\nBlue,"quote: "" and comma: ,"',
    'Title,Description\r\nBlue,"CR\ronly in a quoted cell"\r\n',
  ]) {
    const result = describeExport(batch({ csv }), ITEM_ID);
    assert.equal(result.ok, true, csv);
    assert.equal(result.delivered.csv, csv);
    assert.equal(result.delivered.row_count, 1);
  }
});

test("shared CSV writer output retains exactly one logical row and original bytes", () => {
  for (const description of ['Blue, cotton', 'Quote "in" title', 'Line one\nLine two',
    'Line one\r\nLine two', '"', '', ' padded ']) {
    const csv = writeCsv(["Title", "Description", "Optional"], [["Fictional garment", description, null]]);
    const result = describeExport(batch({ csv }), ITEM_ID);
    assert.equal(result.ok, true);
    assert.equal(result.delivered.csv, csv);
    assert.equal(result.delivered.row_count, 1);
  }
});

test("wrong or malformed single-item metadata fails closed before delivery or preview", async () => {
  const foreignId = "99999999-9999-4999-8999-999999999999";
  const privateCsv = "Title,Description\nUnexpected,private-fixture-value";
  const invalid = [
    null, undefined, [], "not JSON object", {},
    batch({ csv: privateCsv, exported: [{ item_id: foreignId, row_index: 0 }] }),
    batch({ csv: privateCsv, exported: [] }),
    batch({ csv: privateCsv, exported: [null] }),
    batch({ csv: privateCsv, exported: [{ item_id: ITEM_ID, row_index: 1 }] }),
    batch({ csv: privateCsv, exported: [{ item_id: ITEM_ID, row_index: "0" }] }),
    batch({ csv: privateCsv, exported: [{ item_id: ITEM_ID }] }),
    batch({ csv: privateCsv, exported: [{ item_id: ITEM_ID, row_index: 0, foreign: foreignId }] }),
    batch({ csv: privateCsv, exported: [{ item_id: ITEM_ID, row_index: 0 }, { item_id: ITEM_ID, row_index: 1 }] }),
    batch({ csv: privateCsv, exported: [{ item_id: ITEM_ID, row_index: 0 }, { item_id: foreignId, row_index: 1 }] }),
    batch({ csv: privateCsv, refused: [{ item_id: ITEM_ID, reason: "insufficient_data", fields: [] }] }),
    batch({ csv: privateCsv, refused: [{ item_id: foreignId, reason: "insufficient_data", fields: [] }] }),
    batch({ csv: privateCsv, refused: null }),
    batch({ csv: privateCsv, warnings: null }),
    batch({ csv: privateCsv, warnings: [{ privateValue: "private-fixture-value" }] }),
    batch({ csv: privateCsv, requires_manual_columns: ["valid", 1] }),
    batch({ csv: privateCsv, requires_manual_columns: undefined }),
    batch({ csv: privateCsv, warnings: undefined }),
    batch({ csv: privateCsv, warnings: Array(1) }),
    batch({ csv: privateCsv, stray: foreignId }),
    batch({ csv: 42 }),
  ];
  for (const bad of invalid) {
    const { events, sink } = sinkRecorder();
    const { delivery, calls } = delivering();
    const result = await runLiveExport({
      client: { createExport: async () => bad }, itemId: ITEM_ID, marketplace: "ebay", sink, delivery,
    });
    assert.equal(result.ok, false);
    assert.equal(result.quotaExceeded, false);
    assert.equal(result.fileProduced, undefined);
    assert.equal(calls.length, 0);
    assert.deepEqual(events.map(e => e.event), ["export_clicked"]);
    assert.match(result.message, /couldn't verify the export response/i);
    assert.doesNotMatch(JSON.stringify(result), /private-fixture-value/);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(foreignId));
  }
});

test("invalid CSV records fail closed despite correct row metadata", async () => {
  const invalid = [
    "", "Title,Description", "Title,Description\r\n", "Title,Description\n\n",
    "Title,Description\nBlue", "Title,Description\nBlue,extra,cell",
    "Title,Description\nBlue,row\nRed,foreign-row",
    "Title,Description\r\nBlue,row\r\n\r\n",
    'Title,Description\nBlue,"unclosed',
    'Title,Description\nBlue,un"quoted',
    'Title,Description\nBlue,"closed"junk',
    'Title,Description\nBlue,"closed" ',
    'Title,Description\nBlue,"closed""',
    "Title,Description\rBlue,row",
    "Title,Description\n,",
    "Title,Description\n ,  ",
    "Title,\nBlue,row",
    "Title,Title\nBlue,row",
    "Title,Description\nBlue,private\0fixture",
  ];
  for (const csv of invalid) {
    const { events, sink } = sinkRecorder();
    const { delivery, calls } = delivering();
    const result = await runLiveExport({
      client: { createExport: async () => batch({ csv }) },
      itemId: ITEM_ID, marketplace: "poshmark", sink, delivery,
    });
    assert.equal(result.ok, false, JSON.stringify(csv));
    assert.equal(result.fileProduced, undefined);
    assert.equal(calls.length, 0);
    assert.deepEqual(events.map(e => e.event), ["export_clicked"]);
    assert.equal(result.message, "We couldn't verify the export response, so nothing was shared or copied. Try again.");
  }
});

// ---------------------------------------------------------------------------------------------
// Guarded local dispatch: no provider, actual network, or session verification.
// ---------------------------------------------------------------------------------------------

test("a known observed user mismatch after deferred auth fails closed before fetch", async () => {
  let resolveAuth;
  let authStarted;
  const started = new Promise(resolve => { authStarted = resolve; });
  const pending = new Promise(resolve => { resolveAuth = resolve; });
  const fetchImpl = recordingFetch(() => responseOf({ body: batch() }));
  const client = createApiClient({
    baseUrl: "https://example.invalid/", getAuth: () => { authStarted(); return pending; }, fetchImpl,
  });
  const { events, sink } = sinkRecorder();
  const { delivery, calls } = delivering();
  const running = runLiveExport({
    client, itemId: ITEM_ID, marketplace: "ebay", expectedUserId: "local-before",
    sink, delivery, isCurrent: () => true, // mismatch is rejected even if the caller guard missed it
  });
  await started;
  resolveAuth({ accessToken: "new-token-fixture", userId: "local-after" });
  const result = await running;
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(result.fileProduced, undefined);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(calls.length, 0);
  assert.deepEqual(events.map(e => e.event), ["export_clicked"]);
  assert.doesNotMatch(JSON.stringify(result), /new-token-fixture|local-after/);
});

test("paired export auth aborts source replacement/restoration and observed identity change during lookup", async () => {
  const { captureExportAuth } = core;
  for (const change of ["replace", "restore", "observed-user"]) {
    let currentUser = "synthetic-user";
    let sourceRevision = 1;
    let resolveToken;
    let tokenStarted;
    const started = new Promise(resolve => { tokenStarted = resolve; });
    const pending = new Promise(resolve => { resolveToken = resolve; });
    const originalSource = {
      getUserId: () => currentUser,
      getAccessToken: () => { tokenStarted(); return pending; },
    };
    let source = originalSource;
    const getExportAuth = () => captureExportAuth(() => ({ source, revision: sourceRevision }));
    const fetchImpl = recordingFetch(() => responseOf({ body: batch() }));
    const client = createApiClient({ baseUrl: "https://example.invalid/", getExportAuth, fetchImpl });
    const { events, sink } = sinkRecorder();
    const { delivery, calls } = delivering();
    const running = runLiveExport({
      client, itemId: ITEM_ID, marketplace: "ebay", expectedUserId: "synthetic-user",
      sink, delivery, isCurrent: () => true,
    });
    await started;
    if (change === "observed-user") currentUser = "changed-user";
    else {
      source = { getUserId: () => "synthetic-user", getAccessToken: async () => "other-token" };
      sourceRevision++;
      if (change === "restore") { source = originalSource; sourceRevision++; }
    }
    resolveToken("old-token-fixture");
    const result = await running;
    assert.equal(result.ok, false, change);
    assert.equal(result.cancelled, true, change);
    assert.equal(fetchImpl.calls.length, 0, change);
    assert.equal(calls.length, 0, change);
    assert.equal(result.fileProduced, undefined, change);
    assert.deepEqual(events.map(e => e.event), ["export_clicked"]);
  }
});

test("paired auth source is rechecked immediately before dispatch, even after token lookup returned", async () => {
  const { captureExportAuth } = core;
  let revision = 1;
  const source = { getUserId: () => "synthetic-user", getAccessToken: async () => "fixture-token" };
  const fetchImpl = recordingFetch(() => responseOf({ body: batch() }));
  const client = createApiClient({
    baseUrl: "https://example.invalid/", fetchImpl,
    getExportAuth: async () => {
      const snapshot = await captureExportAuth(() => ({ source, revision }));
      revision++;
      return snapshot;
    },
  });
  const { events, sink } = sinkRecorder();
  const { delivery, calls } = delivering();
  const result = await runLiveExport({
    client, itemId: ITEM_ID, marketplace: "ebay", expectedUserId: "synthetic-user", sink, delivery,
  });
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(calls.length, 0);
  assert.deepEqual(events.map(e => e.event), ["export_clicked"]);
});

test("valid guarded export has unchanged wire payload and paired credentials; other paths unchanged", async () => {
  const { captureExportAuth } = core;
  const source = {
    getUserId: () => "synthetic-user",
    getAccessToken: async () => "paired-token",
  };
  let pairedReads = 0;
  let ordinaryReads = 0;
  const fetchImpl = recordingFetch(() => responseOf({ body: batch() }));
  const client = createApiClient({
    baseUrl: "https://example.invalid/", fetchImpl,
    getAuth: () => { ordinaryReads++; return { accessToken: "ordinary-token", userId: "ordinary-user" }; },
    getExportAuth: () => {
      pairedReads++;
      return captureExportAuth(() => ({ source, revision: 1 }));
    },
  });
  const { events, sink } = sinkRecorder();
  const { delivery, calls } = delivering();
  const result = await runLiveExport({
    client, itemId: ITEM_ID, marketplace: "ebay", expectedUserId: "synthetic-user",
    sink, delivery, isCurrent: () => true,
  });
  assert.equal(result.ok, true);
  assert.equal(pairedReads, 1);
  assert.equal(ordinaryReads, 0);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(headerValue(fetchImpl.calls[0].init.headers, "authorization"), "Bearer paired-token");
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].init.body), { marketplace: "ebay", item_ids: [ITEM_ID] });
  assert.equal(calls.length, 1);
  assert.deepEqual(events.map(e => e.event), ["export_clicked", "export_delivered"]);

  await client.getUsage(); // different endpoint must use the original resolution path
  await client.createExport({ marketplace: "ebay", item_ids: [ITEM_ID] }); // unguarded caller unchanged
  assert.equal(ordinaryReads, 2);
  assert.equal(pairedReads, 1);
  assert.equal(headerValue(fetchImpl.calls[1].init.headers, "authorization"), "Bearer ordinary-token");
  assert.equal(headerValue(fetchImpl.calls[2].init.headers, "authorization"), "Bearer ordinary-token");
});

test("guarded local-dev export preserves matching no-token credential path", async () => {
  const source = {
    getUserId: () => "synthetic-local-user",
    getAccessToken: async () => null,
  };
  const fetchImpl = recordingFetch(() => responseOf({ body: batch() }));
  const client = createApiClient({
    baseUrl: "https://example.invalid/", fetchImpl,
    getExportAuth: () => core.captureExportAuth(() => ({ source, revision: 1 })),
  });
  const result = await runLiveExport({
    client, itemId: ITEM_ID, marketplace: "ebay", expectedUserId: "synthetic-local-user",
    sink: sinkRecorder().sink, delivery: delivering().delivery,
  });
  assert.equal(result.ok, true);
  assert.equal(headerValue(fetchImpl.calls[0].init.headers, "X-SnapList-User-Id"), "synthetic-local-user");
  assert.equal(headerValue(fetchImpl.calls[0].init.headers, "authorization"), undefined);
});

test("a guarded export without a current configured auth source does not dispatch", async () => {
  const fetchImpl = recordingFetch(() => responseOf({ body: batch() }));
  const client = createApiClient({
    baseUrl: "https://example.invalid/", fetchImpl,
    getExportAuth: () => core.captureExportAuth(() => ({ source: null, revision: 1 })),
  });
  const { events, sink } = sinkRecorder();
  const { delivery, calls } = delivering();
  const result = await runLiveExport({
    client, itemId: ITEM_ID, marketplace: "ebay", expectedUserId: "synthetic-user", sink, delivery,
  });
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(calls.length, 0);
  assert.deepEqual(events.map(e => e.event), ["export_clicked"]);
});

test("after fetch was invoked, later invalidation cannot recall it but still prevents delivery", async () => {
  let active = true;
  let enteredFetch;
  let resolveFetch;
  const started = new Promise(resolve => { enteredFetch = resolve; });
  const response = new Promise(resolve => { resolveFetch = resolve; });
  const fetchImpl = recordingFetch(() => { enteredFetch(); return response; });
  const client = clientWith(fetchImpl);
  const { events, sink } = sinkRecorder();
  const { delivery, calls } = delivering();
  const running = runLiveExport({
    client, itemId: ITEM_ID, marketplace: "ebay", expectedUserId: CREDS.userId, sink, delivery,
    isCurrent: () => active,
  });
  await started;
  active = false;
  resolveFetch(responseOf({ body: batch() }));
  const result = await running;
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(calls.length, 0);
  assert.deepEqual(events.map(e => e.event), ["export_clicked"]);
});

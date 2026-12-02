/**
 * The live API client (`src/lib/apiCore.ts`) — E6-T3.
 *
 * Everything tested here is the wire contract the mobile app depends on:
 *   - `API_BASE` with a trailing slash must not produce `//v1/...`;
 *   - auth is Bearer when a Supabase token exists, otherwise `X-SnapList-User-Id`;
 *   - a non-2xx body is the `{error:{code,message,details}}` envelope, parsed into one error
 *     type (with 402 recognisable as the quota wall);
 *   - `POST /v1/items` carries `Idempotency-Key` and never reuses a short key.
 *
 * `fetch` is mocked locally; nothing here touches the network. The module is compiled with the
 * repo's own `typescript` (same approach as `storage-contract.test.mjs`) because `node --test`
 * cannot import TypeScript. `apiCore.ts` deliberately has no Expo / React Native imports, so no
 * module double is needed.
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

const scratch = mkdtempSync(join(tmpdir(), "snaplist-api-client-"));

execFileSync(
  process.execPath,
  [
    nodeRequire.resolve("typescript/bin/tsc"),
    join("src", "lib", "apiCore.ts"),
    join("src", "lib", "liveFlow.ts"),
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

const core = nodeRequire(join(scratch, "lib", "apiCore.js"));

const {
  ApiError,
  buildAuthHeaders,
  createApiClient,
  joinApiUrl,
  normalizeApiBase,
  parseApiError,
  requestJson,
} = core;

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// Mock fetch helpers (no network)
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

// ---------------------------------------------------------------------------------------------
// Base URL
// ---------------------------------------------------------------------------------------------

test("normalizeApiBase strips whitespace and trailing slashes", () => {
  assert.equal(normalizeApiBase(" https://api.example.com/ "), "https://api.example.com");
  assert.equal(normalizeApiBase("https://api.example.com///"), "https://api.example.com");
  assert.equal(normalizeApiBase(""), "");
  assert.equal(normalizeApiBase(null), "");
});

test("joinApiUrl never emits a double slash and accepts either path form", () => {
  assert.equal(
    joinApiUrl("https://api.example.com/", "/v1/items"),
    "https://api.example.com/v1/items",
  );
  assert.equal(
    joinApiUrl("https://api.example.com", "v1/items"),
    "https://api.example.com/v1/items",
  );
  assert.equal(
    joinApiUrl("https://api.example.com///", "/v1/items"),
    "https://api.example.com/v1/items",
  );
  assert.equal(joinApiUrl("", "/v1/usage"), "/v1/usage");
  // A query string on the path is preserved verbatim.
  assert.equal(
    joinApiUrl("https://api.example.com", "/v1/jobs/x?verbose=1"),
    "https://api.example.com/v1/jobs/x?verbose=1",
  );
});

// ---------------------------------------------------------------------------------------------
// Auth headers
// ---------------------------------------------------------------------------------------------

test("a Supabase token becomes Bearer auth", () => {
  const headers = buildAuthHeaders({ accessToken: "tok", userId: "uid" });
  assert.equal(headerValue(headers, "authorization"), "Bearer tok");
  assert.equal(headerValue(headers, "x-snaplist-user-id"), undefined);
});

test("without a token the local-dev user id header is used", () => {
  const headers = buildAuthHeaders({ accessToken: null, userId: "uid" });
  assert.equal(headerValue(headers, "x-snaplist-user-id"), "uid");
  assert.equal(headerValue(headers, "authorization"), undefined);
});

test("no identity means no auth headers", () => {
  assert.deepEqual(buildAuthHeaders(null), {});
  assert.deepEqual(buildAuthHeaders({ accessToken: null, userId: null }), {});
  assert.deepEqual(buildAuthHeaders({ accessToken: "", userId: "" }), {});
});

// ---------------------------------------------------------------------------------------------
// Error envelope
// ---------------------------------------------------------------------------------------------

const QUOTA_BODY = JSON.stringify({
  error: {
    code: "quota_exceeded",
    message: "Free plan allows 3 items per month.",
    retry_after_seconds: null,
    details: { plan: "free", limit: "3", used: "3" },
  },
});

test("the error envelope becomes an ApiError with code/details", () => {
  const error = parseApiError(402, QUOTA_BODY);
  assert.ok(error instanceof ApiError);
  assert.equal(error.status, 402);
  assert.equal(error.code, "quota_exceeded");
  assert.equal(error.message, "Free plan allows 3 items per month.");
  assert.deepEqual(error.details, { plan: "free", limit: "3", used: "3" });
  assert.equal(error.retryAfterSeconds, null);
  assert.equal(error.isQuotaExceeded, true);
});

test("a non-JSON body still yields a typed error keyed on the status", () => {
  const error = parseApiError(502, "<html>bad gateway</html>");
  assert.ok(error instanceof ApiError);
  assert.equal(error.status, 502);
  assert.equal(error.code, "internal");
  assert.match(error.message, /bad gateway/);
  assert.equal(error.details, null);
});

test("an empty body falls back to the status", () => {
  const error = parseApiError(401, "");
  assert.equal(error.code, "unauthorized");
  assert.equal(error.message, "Request failed with HTTP 401");
  assert.equal(error.isUnauthorized, true);
});

test("Retry-After is read when the envelope does not carry retry_after_seconds", () => {
  const error = parseApiError(429, "", "17");
  assert.equal(error.retryAfterSeconds, 17);
  // A non-numeric header is ignored rather than producing NaN.
  assert.equal(parseApiError(429, "", "soon").retryAfterSeconds, null);
});

// ---------------------------------------------------------------------------------------------
// Typed calls
// ---------------------------------------------------------------------------------------------

function clientWith(fetchImpl, overrides = {}) {
  return createApiClient({
    baseUrl: "https://api.example.com/",
    getAuth: () => CREDS,
    fetchImpl,
    ...overrides,
  });
}

test("createItem posts the JSON description with idempotency and auth headers", async () => {
  const created = {
    item_id: "11111111-1111-4111-8111-111111111111",
    job_id: "22222222-2222-4222-8222-222222222222",
    upload_url: "https://api.example.com/v1/uploads/source.jpg?exp=1&sig=aa",
  };
  const fetchImpl = recordingFetch(() => responseOf({ status: 202, body: created }));
  const api = clientWith(fetchImpl);

  const input = {
    filename: "capture.jpg",
    content_type: "image/jpeg",
    byte_size: 287,
    source_sha256: "c".repeat(64),
  };
  const result = await api.createItem(input, "upload-12345");

  assert.deepEqual(result, created);
  assert.equal(fetchImpl.calls.length, 1);
  const [{ url, init }] = fetchImpl.calls;
  assert.equal(url, "https://api.example.com/v1/items");
  assert.equal(init.method, "POST");
  assert.equal(headerValue(init.headers, "content-type"), "application/json");
  assert.equal(headerValue(init.headers, "idempotency-key"), "upload-12345");
  assert.equal(headerValue(init.headers, "authorization"), "Bearer access-token");
  assert.deepEqual(JSON.parse(init.body), input);
});

test("no access token sends the local-dev header instead", async () => {
  const fetchImpl = recordingFetch(() =>
    responseOf({ body: { plan: "free", items_remaining: 2 } }),
  );
  const api = clientWith(fetchImpl, { getAuth: () => ({ accessToken: null, userId: "uid-1" }) });
  await api.getUsage();
  const [{ init }] = fetchImpl.calls;
  assert.equal(headerValue(init.headers, "x-snaplist-user-id"), "uid-1");
  assert.equal(headerValue(init.headers, "authorization"), undefined);
});

test("the typed endpoints address the contract paths", async () => {
  const fetchImpl = recordingFetch((url) => {
    if (url.includes("/v1/jobs/")) {
      return responseOf({
        body: {
          id: "job-1",
          item_id: "item-1",
          kind: "full",
          state: "queued",
          reason_code: null,
          attempts: 0,
          progress: 0,
          error_detail: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
          started_at: null,
          finished_at: null,
        },
      });
    }
    if (url.endsWith("/attributes")) {
      return responseOf({ body: { category: "top", colors: ["black"] } });
    }
    if (url.includes("/v1/items/")) {
      return responseOf({ body: { item_id: "item-1", attributes: null } });
    }
    return responseOf({ body: { plan: "free" } });
  });
  const api = clientWith(fetchImpl);

  await api.getJob("job-1");
  await api.getItem("item-1");
  await api.patchAttributes("item-1", { category: "top", colors: ["black"] }, 4);
  await api.getUsage();

  assert.deepEqual(
    fetchImpl.calls.map((call) => [call.init.method, new URL(call.url).pathname]),
    [
      ["GET", "/v1/jobs/job-1"],
      ["GET", "/v1/items/item-1"],
      ["PATCH", "/v1/items/item-1/attributes"],
      ["GET", "/v1/usage"],
    ],
  );

  const patchCall = fetchImpl.calls[2];
  assert.equal(headerValue(patchCall.init.headers, "x-snaplist-fields-touched"), "4");
  assert.deepEqual(JSON.parse(patchCall.init.body), { category: "top", colors: ["black"] });
});

test("a 402 create rejects with the quota ApiError", async () => {
  const fetchImpl = recordingFetch(() => responseOf({ status: 402, body: QUOTA_BODY }));
  const api = clientWith(fetchImpl);
  await assert.rejects(
    () =>
      api.createItem(
        { filename: "x.jpg", content_type: "image/jpeg", byte_size: 1, source_sha256: "a".repeat(64) },
        "upload-12345",
      ),
    (error) => error instanceof ApiError && error.isQuotaExceeded && error.status === 402,
  );
});

test("an idempotency key outside 8-200 chars is refused before any request", async () => {
  const fetchImpl = recordingFetch(() => responseOf({ body: {} }));
  const api = clientWith(fetchImpl);
  const input = {
    filename: "x.jpg",
    content_type: "image/jpeg",
    byte_size: 1,
    source_sha256: "a".repeat(64),
  };

  await assert.rejects(() => api.createItem(input, "short"), ApiError);
  await assert.rejects(() => api.createItem(input, "x".repeat(201)), ApiError);
  assert.equal(fetchImpl.calls.length, 0, "no request may be made with an invalid key");
});

test("auth is resolved per request, not captured once", async () => {
  let token = "first";
  const fetchImpl = recordingFetch(() => responseOf({ body: { ok: true } }));
  const api = createApiClient({
    baseUrl: "https://api.example.com",
    getAuth: async () => ({ accessToken: token, userId: null }),
    fetchImpl,
  });

  await api.getUsage();
  token = "second";
  await api.getUsage();

  assert.equal(headerValue(fetchImpl.calls[0].init.headers, "authorization"), "Bearer first");
  assert.equal(headerValue(fetchImpl.calls[1].init.headers, "authorization"), "Bearer second");
});

test("a transport failure becomes an ApiError with status 0", async () => {
  const fetchImpl = async () => {
    throw new Error("connection reset");
  };
  await assert.rejects(
    () => requestJson("https://api.example.com/v1/usage", { fetchImpl }),
    (error) => error instanceof ApiError && error.status === 0 && /connection reset/.test(error.message),
  );
});

/**
 * Transport primitives for the live API — fetched from `API_BASE` (E6-T3).
 *
 * This module is deliberately free of Expo / React Native imports so the node test suite can
 * compile and require it without a module double (see `test/api-client.test.mjs`). Everything
 * that needs a platform module lives one layer up, in `api.ts` / `upload.ts`.
 *
 * The wire contract is `docs/CONTRACTS.md` and `apps/api/schemas.py`:
 *   - `POST /v1/items`      -> 202 `{item_id, job_id, upload_url}`
 *   - `GET  /v1/jobs/{id}`  -> `Job`
 *   - `GET  /v1/items/{id}` -> `AssetPack` (five keys)
 *   - `PATCH /v1/items/{id}/attributes` -> `ItemAttributes`
 *   - `GET  /v1/usage`      -> `Usage`
 *   - `POST /v1/exports`    -> `ExportBatchResponse` (`apps/api/routers/exports.py`)
 *   - `GET  /v1/paywall/variant` -> `{variant: "a"|"b"|"c"}` (E8-T4, `apps/api/routers/usage.py`)
 *   - errors are always `{error:{code,message,retry_after_seconds,details}}`
 *
 * Auth is whichever identity the server accepts:
 *   - `Authorization: Bearer <access token>` when a Supabase session exists;
 *   - otherwise `X-SnapList-User-Id: <uuid>` (the local-dev / anonymous stand-in).
 *
 * `Idempotency-Key` must be 8-200 characters (`apps/api/routers/items.py`). A caller retries a
 * create with the SAME key so a lost response recovers the original item instead of spending a
 * second quota unit.
 */

import type { ItemAttributes, ReasonCode } from "./types";

/** The subset of `fetch` this module needs; injectable so tests never touch the network. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ApiAuthCredentials {
  accessToken: string | null;
  userId: string | null;
}

/** Local-only cancellation; no request was handed to fetch by the guarded path. */
export class ExportDispatchCancelled extends Error {
  constructor() {
    super("Export intent changed before dispatch.");
    this.name = "ExportDispatchCancelled";
  }
}

/** Local observed identity and selection, never serialized into a wire request. */
export interface ExportDispatchGuard {
  isCurrent: () => boolean;
  /** Undefined means the caller has not supplied an observed identity. */
  expectedUserId?: string | null;
}

export interface ExportAuthSource {
  /** Local source for an access token; token ownership is verified by the server. */
  getAccessToken: () => Promise<string | null>;
  /** AuthProvider-observed local user ID, not provider verification. */
  getUserId: () => string | null;
}

export interface ExportAuthSnapshot {
  credentials: ApiAuthCredentials;
  /** Re-check the same source and observed local identity immediately before fetch. */
  isCurrent: () => boolean;
}

/**
 * Resolve credentials against one observed local auth source. A configuration
 * revision also detects replacement/restoration of the source during the
 * await. This is not JWT identity validation or a provider session epoch.
 */
export async function captureExportAuth(
  readSource: () => { source: ExportAuthSource | null; revision: number },
): Promise<ExportAuthSnapshot> {
  const initial = readSource();
  const source = initial.source;
  if (!source) throw new ExportDispatchCancelled();
  const userId = source.getUserId();
  const isCurrent = () => {
    const latest = readSource();
    return latest.source === source && latest.revision === initial.revision &&
      source.getUserId() === userId;
  };
  const accessToken = await source.getAccessToken();
  if (!isCurrent()) throw new ExportDispatchCancelled();
  return { credentials: { accessToken, userId }, isCurrent };
}

// ---------------------------------------------------------------------------
// Wire response types (hand-written mirrors of apps/api/schemas.py)
// ---------------------------------------------------------------------------

export interface CreateItemInput {
  filename: string;
  content_type: string;
  byte_size: number;
  source_sha256: string;
}

export interface CreateItemResponse {
  item_id: string;
  job_id: string;
  upload_url: string | null;
}

export type JobStateWire = "queued" | "running" | "done" | "failed";
export type JobKindWire = "full" | "prettify" | "attributes" | "vton" | "export";

export interface JobResponse {
  id: string;
  item_id: string;
  kind: JobKindWire;
  state: JobStateWire;
  reason_code: ReasonCode | null;
  attempts: number;
  progress: number;
  error_detail: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface AssetPackResponse {
  item_id: string;
  prettified_url: string | null;
  cutout_url: string | null;
  on_model_urls: string[];
  attributes: ItemAttributes | null;
}

export interface UsageResponse {
  plan: "free" | "starter" | "pro";
  period_start: string;
  period_end: string;
  items_included: number;
  items_used: number;
  items_remaining: number;
  on_model_included: number;
  on_model_used: number;
}

/** The three marketplaces the frozen `ExportRequest` accepts (`apps/api/schemas.py`). */
export type MarketplaceWire = "ebay" | "poshmark" | "vinted";

/**
 * `POST /v1/exports` request body. `item_ids` are SERVER item ids (`server_item_id` on a
 * `DraftItem`), not the local draft key — the server resolves them against the caller's account
 * and answers 404 for anything else.
 */
export interface CreateExportInput {
  marketplace: MarketplaceWire;
  item_ids: string[];
}

/** An export refusal is a seller fixable gap, never a `Job.reason_code` (`responses.py`). */
export type ExportRefusalReason = "insufficient_data";

export interface ExportedRow {
  item_id: string;
  /** Zero-based index among data rows (the header is not counted). */
  row_index: number;
}

export interface RefusedRow {
  item_id: string;
  reason: ExportRefusalReason;
  fields: string[];
}

/**
 * `POST /v1/exports` default (JSON) representation, mirroring `ExportBatchResponse` in
 * `apps/api/responses.py`. `requires_manual_columns` is always present (empty means "nothing to
 * fill"); a non-empty `refused` on a 200 is a partial export, not a failure.
 */
export interface ExportBatchResponse {
  csv: string;
  requires_manual_columns: string[];
  exported: ExportedRow[];
  refused: RefusedRow[];
  warnings: string[];
}

/**
 * `POST /v1/items/{id}/on-model` (E6-T4 follow-up).
 *
 * The route has no `response_model` in `apps/api/routers/items.py`: today it always raises —
 * 402 `plan_required` for a non-Pro caller and 501 `not_implemented` for a Pro caller. A 2xx
 * is therefore a future, accepted-enqueue shape; the fields below mirror what a queue enqueue
 * (the sibling `/rerender` route) returns, all optional so an empty 2xx body still parses.
 */
export interface OnModelResponse {
  item_id?: string;
  job_id?: string;
  state?: string | null;
}

/** The sticky, server-assigned A/B variant (ADR-005 §2, `GET /v1/paywall/variant`). */
export type PaywallVariantWire = "a" | "b" | "c";

export interface PaywallVariantResponse {
  variant: PaywallVariantWire;
}

/** The API's `Idempotency-Key` bounds (`apps/api/routers/items.py`). */
export const IDEMPOTENCY_KEY_MIN_LENGTH = 8;
export const IDEMPOTENCY_KEY_MAX_LENGTH = 200;

export function isValidIdempotencyKey(key: string | null | undefined): boolean {
  if (typeof key !== "string") return false;
  const trimmed = key.trim();
  return (
    trimmed.length >= IDEMPOTENCY_KEY_MIN_LENGTH &&
    trimmed.length <= IDEMPOTENCY_KEY_MAX_LENGTH
  );
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, string> | null;
  readonly retryAfterSeconds: number | null;

  constructor(
    status: number,
    code: string,
    message: string,
    options: {
      details?: Record<string, string> | null;
      retryAfterSeconds?: number | null;
    } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = options.details ?? null;
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
  }

  /** A 402 from `POST /v1/items` is the free-tier wall; `code` is the contract's signal. */
  get isQuotaExceeded(): boolean {
    return this.status === 402 || this.code === "quota_exceeded";
  }

  get isUnauthorized(): boolean {
    return this.status === 401 || this.code === "unauthorized";
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asStringMap(value: unknown): Record<string, string> | null {
  const record = asRecord(value);
  if (!record) return null;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(record)) {
    if (typeof raw === "string") out[key] = raw;
    else if (typeof raw === "number" || typeof raw === "boolean") out[key] = String(raw);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** The contract's `ErrorCode` for a response that carried no parseable body. */
function defaultCodeForStatus(status: number): string {
  switch (status) {
    case 400:
    case 409:
    case 413:
    case 415:
    case 422:
    case 429:
      return "invalid_request";
    case 401:
      return "unauthorized";
    case 402:
      return "quota_exceeded";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 501:
      return "not_implemented";
    default:
      return status >= 500 ? "internal" : "invalid_request";
  }
}

function parseRetryAfter(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

/**
 * Parse the `{error:{code,message,details}}` envelope into an `ApiError`.
 *
 * A body that is not JSON (a proxy's HTML 502, an empty 500) is still an `ApiError`: the
 * status is the only trustworthy fact in that case, so the code falls back to the status map
 * and the message is the status text, never a stack trace.
 */
export function parseApiError(
  status: number,
  bodyText: string,
  retryAfterHeader: string | null = null,
): ApiError {
  let parsed: unknown = null;
  if (bodyText && bodyText.trim().length > 0) {
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      // Not JSON — fall through to the status-derived error.
    }
  }

  const envelope = asRecord(parsed);
  const body = envelope ? asRecord(envelope.error) : null;

  const code =
    body && typeof body.code === "string" && body.code.length > 0
      ? body.code
      : defaultCodeForStatus(status);
  const message =
    body && typeof body.message === "string" && body.message.length > 0
      ? body.message
      : bodyText.trim().length > 0
        ? bodyText.trim().slice(0, 500)
        : `Request failed with HTTP ${status}`;

  let retryAfterSeconds: number | null = null;
  if (body && typeof body.retry_after_seconds === "number") {
    retryAfterSeconds = body.retry_after_seconds;
  } else {
    retryAfterSeconds = parseRetryAfter(retryAfterHeader);
  }

  return new ApiError(status, code, message, {
    details: body ? asStringMap(body.details) : null,
    retryAfterSeconds,
  });
}

// ---------------------------------------------------------------------------
// URL + auth helpers
// ---------------------------------------------------------------------------

/**
 * `API_BASE` may be configured with a trailing slash (or whitespace from an EAS var). Every
 * request goes through this so a double slash never reaches the wire and `//v1/items` is not
 * treated as a protocol-relative URL.
 */
export function normalizeApiBase(raw: string | null | undefined): string {
  return (raw ?? "").trim().replace(/\/+$/, "");
}

/** Join a normalized base with an absolute API path. */
export function joinApiUrl(base: string, path: string): string {
  const normalized = normalizeApiBase(base);
  if (!path) return normalized;
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${normalized}${suffix}`;
}

/**
 * Auth headers for the current identity.
 *
 * A Supabase access token is preferred. Only when there is no token does the local-dev header
 * appear, because the server refuses `X-SnapList-User-Id` outright whenever a JWT source is
 * configured (`apps/api/auth.py`).
 */
export function buildAuthHeaders(
  credentials: ApiAuthCredentials | null | undefined,
): Record<string, string> {
  if (credentials && credentials.accessToken) {
    return { Authorization: `Bearer ${credentials.accessToken}` };
  }
  if (credentials && credentials.userId) {
    return { "X-SnapList-User-Id": credentials.userId };
  }
  return {};
}

// ---------------------------------------------------------------------------
// JSON request
// ---------------------------------------------------------------------------

export interface RequestJsonOptions {
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  body?: unknown;
  headers?: Record<string, string>;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  /** Optional export-only fence; evaluated after building the request, before fetch. */
  beforeDispatch?: () => boolean;
}

/**
 * One JSON request with the contract's error handling.
 *
 * `fetchImpl` is injected for tests. When it is omitted the platform `fetch` is used. A
 * transport failure becomes an `ApiError` with `status: 0`, so callers have a single error
 * type to reason about instead of a mix of `TypeError` and `ApiError`.
 */
export async function requestJson<T>(
  url: string,
  options: RequestJsonOptions = {},
): Promise<T> {
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as FetchLike | undefined);
  if (!fetchImpl) {
    throw new ApiError(0, "internal", "No fetch implementation is available.");
  }

  const method = options.method ?? "GET";
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(options.headers ?? {}),
  };

  let response: Response;
  try {
    const init: RequestInit = {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    };
    // No await between this check and handing the request to fetch. This
    // does not cancel any request that a prior call already dispatched.
    if (options.beforeDispatch && !options.beforeDispatch()) {
      throw new ExportDispatchCancelled();
    }
    response = await fetchImpl(url, init);
  } catch (error) {
    if (error instanceof ExportDispatchCancelled) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError(0, "internal", `Network request failed: ${message}`);
  }

  const text = await response.text();
  if (!response.ok) {
    const retryAfter = response.headers?.get?.("retry-after") ?? null;
    throw parseApiError(response.status, text, retryAfter);
  }

  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(
      response.status,
      "internal",
      "The server returned a success status but the body was not valid JSON.",
    );
  }
}

// ---------------------------------------------------------------------------
// Typed client
// ---------------------------------------------------------------------------

export interface ApiClientConfig {
  baseUrl: string;
  /** Resolved per request: an access token can expire, and the mock session can change. */
  getAuth?: () => ApiAuthCredentials | Promise<ApiAuthCredentials>;
  /** Only the guarded export path uses this source-paired local auth snapshot. */
  getExportAuth?: () => ExportAuthSnapshot | Promise<ExportAuthSnapshot>;
  fetchImpl?: FetchLike;
}

export interface ApiClient {
  readonly baseUrl: string;
  createItem(input: CreateItemInput, idempotencyKey: string): Promise<CreateItemResponse>;
  getJob(jobId: string): Promise<JobResponse>;
  getItem(itemId: string): Promise<AssetPackResponse>;
  patchAttributes(
    itemId: string,
    attributes: ItemAttributes,
    fieldsTouched?: number,
  ): Promise<ItemAttributes>;
  getUsage(): Promise<UsageResponse>;
  createCheckout(input: {
    plan: "starter" | "pro";
    success_url: string;
    cancel_url: string;
  }, key: string): Promise<{ checkout_url: string; session_id: string }>;
  /**
   * `POST /v1/items/{id}/on-model`. Deliberately a real request in live mode: the server's 402
   * (plan) / 501 (not implemented) is the honest answer, and the client must not simulate a
   * render it did not get. No `Idempotency-Key` — the route does not accept one.
   */
  requestOnModel(itemId: string): Promise<OnModelResponse>;
  /**
   * `POST /v1/exports`. A 200 is a file (possibly partial); an all-refused batch is a 422, so a
   * successful server response should carry at least one exported row. Runtime export
   * validation is handled separately; the optional local guard is not sent on the wire.
   */
  createExport(input: CreateExportInput, guard?: ExportDispatchGuard): Promise<ExportBatchResponse>;
  /**
   * `GET /v1/paywall/variant`. The account, not the client, chooses the variant; a caller cannot
   * influence it. Read it once per paywall show — the server assigns on first sight and is sticky.
   */
  getPaywallVariant(): Promise<PaywallVariantResponse>;
}

const NO_AUTH: ApiAuthCredentials = { accessToken: null, userId: null };

export function createApiClient(config: ApiClientConfig): ApiClient {
  const baseUrl = normalizeApiBase(config.baseUrl);
  const fetchImpl = config.fetchImpl;

  async function authHeaders(): Promise<Record<string, string>> {
    const credentials = config.getAuth ? await config.getAuth() : NO_AUTH;
    return buildAuthHeaders(credentials);
  }

  async function call<T>(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    options: { body?: unknown; headers?: Record<string, string>; exportGuard?: ExportDispatchGuard } = {},
  ): Promise<T> {
    const guard = options.exportGuard;
    let beforeDispatch: (() => boolean) | undefined;
    let resolvedHeaders: Record<string, string>;
    if (guard) {
      // Only exports with an explicit local guard take this branch. Other
      // endpoints preserve their existing request/auth-resolution behavior.
      if (!guard.isCurrent()) throw new ExportDispatchCancelled();
      const snapshot: ExportAuthSnapshot = config.getExportAuth
        ? await config.getExportAuth()
        : { credentials: config.getAuth ? await config.getAuth() : NO_AUTH, isCurrent: () => true };
      resolvedHeaders = buildAuthHeaders(snapshot.credentials);
      beforeDispatch = () => guard.isCurrent() && snapshot.isCurrent() &&
        (guard.expectedUserId === undefined || snapshot.credentials.userId === guard.expectedUserId);
    } else {
      resolvedHeaders = await authHeaders();
    }
    const headers = {
      ...resolvedHeaders,
      ...(options.headers ?? {}),
    };
    return requestJson<T>(joinApiUrl(baseUrl, path), {
      method,
      body: options.body,
      headers,
      ...(beforeDispatch ? { beforeDispatch } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }

  return {
    baseUrl,

    createItem(input, idempotencyKey) {
      const key = (idempotencyKey ?? "").trim();
      if (!isValidIdempotencyKey(key)) {
        return Promise.reject(
          new ApiError(
            0,
            "invalid_request",
            `Idempotency-Key must be ${IDEMPOTENCY_KEY_MIN_LENGTH}-${IDEMPOTENCY_KEY_MAX_LENGTH} characters.`,
          ),
        );
      }
      return call<CreateItemResponse>("POST", "/v1/items", {
        body: input,
        headers: { "Idempotency-Key": key },
      });
    },

    getJob(jobId) {
      return call<JobResponse>("GET", `/v1/jobs/${encodeURIComponent(jobId)}`);
    },

    getItem(itemId) {
      return call<AssetPackResponse>("GET", `/v1/items/${encodeURIComponent(itemId)}`);
    },

    patchAttributes(itemId, attributes, fieldsTouched) {
      const headers: Record<string, string> = {};
      if (typeof fieldsTouched === "number" && Number.isFinite(fieldsTouched)) {
        headers["X-SnapList-Fields-Touched"] = String(Math.max(0, Math.floor(fieldsTouched)));
      }
      return call<ItemAttributes>(
        "PATCH",
        `/v1/items/${encodeURIComponent(itemId)}/attributes`,
        { body: attributes, headers },
      );
    },

    createCheckout(input, key) {
      return call<{ checkout_url: string; session_id: string }>("POST", "/v1/checkout", {
        body: input,
        headers: { "Idempotency-Key": key },
      });
    },

    getUsage() {
      return call<UsageResponse>("GET", "/v1/usage");
    },

    requestOnModel(itemId) {
      return call<OnModelResponse>(
        "POST",
        `/v1/items/${encodeURIComponent(itemId)}/on-model`,
      );
    },

    createExport(input, guard) {
      return call<ExportBatchResponse>("POST", "/v1/exports", { body: input, exportGuard: guard });
    },

    getPaywallVariant() {
      return call<PaywallVariantResponse>("GET", "/v1/paywall/variant");
    },
  };
}

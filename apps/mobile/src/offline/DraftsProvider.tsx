/**
 * DraftsProvider — the local capture queue + offline store (E6-T5) and the
 * billing/paywall state shared by OnModel/Export (E6-T4).
 *
 * Single source of truth for every screen: capture enqueues a DraftItem, review
 * reads `attributes`, on-model reads `on_model_state`, export reads `attributes`,
 * and the draft list persists everything. A captured photo is NEVER lost — it is
 * persisted on every change and, on relaunch, any item left in `queued`/`running`
 * is resumed. The free-tier wall interacts with drafts (not the camera): a 4th
 * capture is saved as `blocked_by_quota`, not discarded.
 *
 * Persistence is real: `./storage.ts` statically imports `expo-file-system` and
 * writes the whole queue to a versioned JSON document in `documentDirectory` on
 * every change, so the queue survives a force-quit (`localStorage` on web is the
 * fallback backend). All job work here is MOCK: no backend is contacted.
 */

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import { AppState } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { createMockExportCounter, type MockExportUsage, type MockExportRecordResult } from "./mockExportUsage";

import {
  createDraftItem,
  makeMockAttributes,
  mockLatencies,
  newItemId,
  simulateJob,
  simulateVtonFail,
  type DraftCaptureSeed,
} from "../lib/mockData";
import { loadDraftItems, saveDraftItems } from "./storage";
import { track } from "../lib/analytics";
import { DraftItem, ItemAttributes, ReasonCode } from "../lib/types";
import { hasApi } from "../lib/env";
import { api, uploadSource } from "../lib/api";
import { ApiError, type JobResponse } from "../lib/apiCore";
import { prepareCapturedPhoto, removeCapturedPhoto } from "../lib/capturePhoto";
import {
  capColors,
  createInputFor,
  errorMessage,
  idempotencyKeyFor,
  eventItemId,
  fetchAssetPackWithRetry,
  jobLatencyMs,
  liveLatenciesForJob,
  mergeLoadedDrafts,
  nextLiveStep,
  reconcileCreate,
  retryDraft,
  shouldResumeOnReconnect,
  withCreateFailure,
  withItemFetchPending,
  withJobDone,
  withJobFailed,
  withJobRunning,
  withLiveLatencies,
  withQuotaBlock,
  withUploadFailure,
  withUploadSuccess,
} from "../lib/liveFlow";
import {
  quotaFromErrorDetails,
  quotaFromUsage,
  type QuotaInfo,
} from "../lib/quota";
import { onModelFailureMessage } from "../lib/onModel";
import { useAuth } from "../auth/AuthProvider";

// NOTE: in live mode this MUST come from GET /v1/usage (CONTRACTS §8) — never a
// hardcoded constant. This mock value (3, the free tier) is used only when there
// is no backend, so design review needs no server. Documented in HANDOFF-mobile.md.
const MOCK_FREE_TIER_ITEM_LIMIT = 3;

export interface CaptureResult {
  quotaExceeded: boolean;
  itemId: string;
}

interface DraftsState {
  items: DraftItem[];
  /** Synchronous local queue observation for guarding async export delivery. */
  getCurrentItems: () => readonly DraftItem[];
  subscribeItemChanges: (listener: () => void) => () => void;
  isPro: boolean;
  /** Install-local illustrative export count, never actual entitlement. Null in live mode. */
  mockExportUsage: MockExportUsage | null;
  getMockExportUsage: () => MockExportUsage | null;
  recordMockExport: () => Promise<MockExportRecordResult>;
  online: boolean;
  /**
   * The caller's own plan and ceiling, read from `GET /v1/usage` (live) or the mock limit.
   * Paywall copy renders these numbers instead of a hardcoded "3 free items"; null means the
   * server has not answered yet and the copy must stay neutral.
   */
  quota: QuotaInfo | null;
  refreshUsage: () => void;
  /** When true, the NEXT attribute PATCH fails (rollback demo, E6-T3). */
  simulatePatchFailure: boolean;
  /**
   * Enqueue one capture.
   *
   * `cameraUri` is the URI `takePictureAsync` returned for a REAL capture (E6-T2). It is
   * `undefined` on the mock path, which keeps the pre-E6-T2 behaviour byte for byte. When it
   * is present the provider persists the photo and computes its description BEFORE committing
   * the draft — so the draft never points at a file that was not durably written, and a
   * force-quit between the shutter and the upload leaves a resumable draft, not a lost photo.
   * A capture that cannot be persisted throws and enqueues nothing.
   */
  capture: (
    mode: "single" | "batch",
    batchIndex?: number,
    cameraUri?: string,
    shutterAt?: string,
  ) => Promise<CaptureResult>;
  retry: (itemId: string) => void;
  patchAttributes: (
    itemId: string,
    patch: Partial<ItemAttributes>,
    fieldsTouched?: number,
  ) => Promise<void>;
  requestOnModel: (itemId: string, modelCard: string) => Promise<void>;
  upgradeToPro: (variant: "a" | "b" | "c") => void;
  toggleSimulatePatchFailure: () => void;
  setOnline: (next: boolean) => void;
  removeItem: (itemId: string) => void;
}

const DraftsContext = createContext<DraftsState | null>(null);

export function useDrafts(): DraftsState {
  const ctx = useContext(DraftsContext);
  if (!ctx) throw new Error("useDrafts must be used within <DraftsProvider>");
  return ctx;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function DraftsProvider(props: { children: React.ReactNode }): JSX.Element {
  const { children } = props;
  // App nests DraftsProvider inside AuthProvider. Live requests must not start until the
  // anonymous session (and therefore the API auth source) exists.
  const auth = useAuth();
  const [items, setItemsState] = useState<DraftItem[]>([]);
  const [isPro, setIsPro] = useState(false);
  const [mockExportCounter] = useState(() => hasApi ? null : createMockExportCounter(AsyncStorage));
  const [mockExportUsage, setMockExportUsage] = useState<MockExportUsage | null>(
    () => mockExportCounter?.snapshot() ?? null,
  );
  useEffect(() => {
    if (!mockExportCounter) return;
    const unsubscribe = mockExportCounter.subscribe(() => setMockExportUsage(mockExportCounter.snapshot()));
    setMockExportUsage(mockExportCounter.snapshot());
    void mockExportCounter.load();
    return unsubscribe;
  }, [mockExportCounter]);
  const getMockExportUsage = useCallback(() => mockExportCounter?.snapshot() ?? null, [mockExportCounter]);
  const recordMockExport = useCallback(async (): Promise<MockExportRecordResult> => {
    if (hasApi || !mockExportCounter) return "unavailable";
    // A mock upgrade is a session-only illustration, never a real paid plan.
    // It does not mutate the persisted free demo counter.
    return isPro ? "recorded" : mockExportCounter.record();
  }, [isPro, mockExportCounter]);
  const [quota, setQuota] = useState<QuotaInfo | null>(() =>
    hasApi
      ? null
      : {
          plan: "free",
          limit: MOCK_FREE_TIER_ITEM_LIMIT,
          used: 0,
          remaining: MOCK_FREE_TIER_ITEM_LIMIT,
        },
  );
  const [online, setOnlineState] = useState(true);
  const [simulatePatchFailure, setSimulatePatchFailureState] = useState(false);

  const itemsRef = useRef<DraftItem[]>([]);
  const itemListeners = useRef(new Set<() => void>());
  const getCurrentItems = useCallback(() => itemsRef.current, []);
  const subscribeItemChanges = useCallback((listener: () => void) => {
    itemListeners.current.add(listener);
    return () => { itemListeners.current.delete(listener); };
  }, []);
  const onlineRef = useRef(true);
  const simulatePatchFailureRef = useRef(false);

  const commit = useCallback((next: DraftItem[]): void => {
    itemsRef.current = next;
    itemListeners.current.forEach((listener) => listener());
    setItemsState(next);
    void saveDraftItems(next);
  }, []);

  const updateItem = useCallback(
    (itemId: string, fn: (it: DraftItem) => DraftItem): void => {
      commit(
        itemsRef.current.map((it) => (it.item_id === itemId ? fn(it) : it)),
      );
    },
    [commit],
  );

  // ---- mock pipeline (API_BASE unset) — byte-for-byte the original behaviour --
  const runMockPipeline = useCallback(
    async (itemId: string): Promise<void> => {
      updateItem(itemId, (it) => ({ ...it, status: "running" }));
      await delay(700); // simulated upload + enqueue
      const result = simulateJob(itemId);
      if (result.status === "failed") {
        const reason: ReasonCode = result.reason_code ?? "internal";
        updateItem(itemId, (it) => ({
          ...it,
          status: "failed",
          reason_code: reason,
        }));
        return;
      }
      const lat = mockLatencies(itemId);
      updateItem(itemId, (it) => ({
        ...it,
        status: "done",
        job_latency_ms: lat.job_latency_ms,
        prettify_latency_ms: lat.prettify_latency_ms,
        attrs_latency_ms: lat.attrs_latency_ms,
      }));
      // Attach attributes from the same generator used at capture time.
      const it = itemsRef.current.find((d) => d.item_id === itemId);
      if (it && it.status === "done" && !it.attributes) {
        updateItem(itemId, (d) => ({ ...d, attributes: makeMockAttributes(itemId) }));
      }
    },
    [updateItem],
  );

  // ---- live pipeline (API_BASE set) -----------------------------------------
  // Signed upload URLs are capabilities with a TTL, so they are held in memory only and
  // re-requested by replaying the create with the stored idempotency key.
  const uploadUrlsRef = useRef<Map<string, string>>(new Map());
  const createInFlightRef = useRef<
    Map<string, Promise<"started" | "quota" | "failed">>
  >(new Map());
  const pipelineInFlightRef = useRef<Set<string>>(new Set());

  /**
   * `POST /v1/items` (idempotent). Writes the server ids back, keeps a fresh signed URL in
   * memory, and emits `upload_started` only now — the event carries the server item id because
   * the events route 404s an id that does not belong to the caller.
   */
  const createOnServer = useCallback(
    (itemId: string): Promise<"started" | "quota" | "failed"> => {
      const existing = createInFlightRef.current.get(itemId);
      if (existing) return existing;

      const run = (async (): Promise<"started" | "quota" | "failed"> => {
        const draft = itemsRef.current.find((d) => d.item_id === itemId);
        if (!draft) return "failed";

        // Only the first successful create is an `upload_started`. An idempotent replay
        // (retry after an expired upload URL) must not double-count the funnel.
        const firstCreate = !draft.server_item_id;
        const key = idempotencyKeyFor(draft);
        // Persist the key BEFORE the request. If the response is lost, the next attempt
        // replays this key and recovers the original item instead of spending another unit.
        updateItem(itemId, (it) => ({
          ...it,
          idempotency_key: key,
          status: "running",
          upload_state: "pending",
          blocked_by_quota: false,
          reason_code: undefined,
          last_error: undefined,
        }));

        // The create describes THIS draft's captured bytes. A draft with no photo metadata
        // (persisted before E6-T2, or a mock capture resumed in live mode) fails here instead
        // of silently uploading the retired 8x8 fixture.
        const input = createInputFor(draft);
        if (!input) {
          updateItem(itemId, (it) =>
            withCreateFailure(
              it,
              "This draft has no captured photo to describe; retake it.",
            ),
          );
          return "failed";
        }

        try {
          const created = await api.createItem(input, key);

          updateItem(itemId, (it) => reconcileCreate(it, created));
          if (created.upload_url) {
            uploadUrlsRef.current.set(itemId, created.upload_url);
          }

          if (firstCreate) {
            const current = itemsRef.current.find((d) => d.item_id === itemId) ?? draft;
            track("upload_started", {
              // The server id: `/v1/events` 404s an item id it cannot resolve for the caller,
              // and the local draft key was never sent to the server. See `eventItemId`.
              item_id: eventItemId({ item_id: itemId, server_item_id: created.item_id }),
              source: "camera",
              capture_mode: current.capture_mode,
              ...(current.capture_mode === "batch" && current.batch_index !== undefined
                ? { batch_index: current.batch_index }
                : {}),
            });
          }

          if (!created.upload_url) {
            updateItem(itemId, (it) =>
              withUploadFailure(it, "The API did not return an upload URL."),
            );
            return "failed";
          }
          return "started";
        } catch (err) {
          if (err instanceof ApiError && err.isQuotaExceeded) {
            // The photo is kept: the paywall interacts with drafts, never with the camera.
            // The 402's own `{plan, limit, used}` is the seller's real ceiling — keep it so the
            // paywall cannot fall back to the free-tier story (CONTRACTS §8).
            const serverQuota = quotaFromErrorDetails(err.details);
            if (serverQuota) setQuota(serverQuota);
            updateItem(itemId, (it) => withQuotaBlock(it));
            return "quota";
          }
          updateItem(itemId, (it) => withCreateFailure(it, errorMessage(err)));
          return "failed";
        }
      })();

      const tracked = run.finally(() => {
        createInFlightRef.current.delete(itemId);
      });
      createInFlightRef.current.set(itemId, tracked);
      return tracked;
    },
    [updateItem],
  );

  /** PUT the staged bytes to the signed URL. A 409 means they are already there. */
  const uploadOnServer = useCallback(
    async (itemId: string): Promise<boolean> => {
      const draft = itemsRef.current.find((d) => d.item_id === itemId);
      if (!draft) return false;
      if (draft.upload_state === "uploaded") return true;

      const uploadUrl = uploadUrlsRef.current.get(itemId);
      if (!uploadUrl) {
        updateItem(itemId, (it) =>
          withUploadFailure(it, "No upload URL is available; retry to request a fresh one."),
        );
        return false;
      }

      // The URI and its description were persisted at capture time, so a resume after a
      // force-quit uploads the same bytes the create described. A draft without them cannot
      // be uploaded honestly — fail it, keep the row, let Retry or a fresh capture fix it.
      const sourceUri = draft.source_uri;
      if (!sourceUri || !draft.photo_content_type) {
        updateItem(itemId, (it) =>
          withUploadFailure(
            it,
            "This draft has no staged photo; retake it to upload real bytes.",
          ),
        );
        return false;
      }

      try {
        await uploadSource(uploadUrl, sourceUri, draft.photo_content_type);
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          // The worker already processed this photo; polling will pick it up.
          uploadUrlsRef.current.delete(itemId);
          updateItem(itemId, (it) => withUploadSuccess(it));
          return true;
        }
        updateItem(itemId, (it) => withUploadFailure(it, errorMessage(err)));
        return false;
      }

      uploadUrlsRef.current.delete(itemId); // one-shot signed capability
      updateItem(itemId, (it) => withUploadSuccess(it));
      return true;
    },
    [updateItem],
  );

  /** `GET /v1/jobs/{id}` with backoff, then `GET /v1/items/{id}` on `done`. */
  const pollJob = useCallback(
    async (itemId: string, jobId: string, serverItemId: string): Promise<void> => {
      const MAX_ATTEMPTS = 90;
      let waitMs = 700;

      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        if (!onlineRef.current) {
          updateItem(itemId, (it) =>
            it.status === "done" ? it : { ...it, status: "queued" },
          );
          return;
        }

        let job: JobResponse;
        try {
          job = await api.getJob(jobId);
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) {
            const message = err.message;
            updateItem(itemId, (it) => withJobFailed(it, "internal", message));
            return;
          }
          // Transient transport failure: keep the draft and back off.
          updateItem(itemId, (it) => ({ ...it, last_error: errorMessage(err) }));
          await delay(waitMs);
          waitMs = Math.min(Math.round(waitMs * 1.5), 10000);
          continue;
        }

        if (job.state === "done") {
          // A transient AssetPack GET must not become a terminal failure: Retry would classify
          // it as a dead job and mint a NEW item, spending a second quota unit for one garment.
          // Retry a few times; if it still fails, leave the draft resumable (job is `done`), so
          // the mount/reconnect resume re-fetches instead of re-creating.
          const fetched = await fetchAssetPackWithRetry({
            client: api,
            itemId: serverItemId,
            isOnline: () => onlineRef.current,
          });
          if (!fetched.ok) {
            updateItem(itemId, (it) => withItemFetchPending(it, fetched.message));
            return;
          }
          const attributes = fetched.attributes;
          const latency = jobLatencyMs(job);
          // E6-T4 emission duty: the live pipeline must measure the CLIENT interval too.
          // `job_latency_ms` above is server-side; `prettify_latency_ms` / `attrs_latency_ms`
          // are shutter → this response (see `liveLatencies` for what is and is not included).
          // `nowMs` is only used when the job row has no usable `finished_at`; it is read
          // before the state update so the measurement is this completion, not a later render.
          const nowMs = Date.now();
          const draftBefore = itemsRef.current.find((it) => it.item_id === itemId);
          const liveLatencies = liveLatenciesForJob(draftBefore?.shutter_at, job, nowMs);
          updateItem(itemId, (it) =>
            withLiveLatencies(withJobDone(it, attributes, latency), liveLatencies),
          );
          return;
        }

        if (job.state === "failed") {
          updateItem(itemId, (it) => withJobFailed(it, job.reason_code));
          return;
        }

        updateItem(itemId, (it) => withJobRunning(it));
        await delay(waitMs);
        waitMs = Math.min(Math.round(waitMs * 1.5), 10000);
      }

      updateItem(itemId, (it) =>
        withJobFailed(it, "internal", "Timed out waiting for the job."),
      );
    },
    [updateItem],
  );

  /** Create (if needed) → upload → poll. Safe to call for resume and retry. */
  const runLivePipeline = useCallback(
    async (itemId: string): Promise<void> => {
      if (pipelineInFlightRef.current.has(itemId)) return;
      pipelineInFlightRef.current.add(itemId);
      try {
        let draft = itemsRef.current.find((d) => d.item_id === itemId);
        if (!draft || draft.status === "done" || draft.blocked_by_quota) return;

        if (!onlineRef.current) {
          updateItem(itemId, (it) =>
            it.status === "done" ? it : { ...it, status: "queued" },
          );
          return;
        }

        if (draft.upload_state !== "uploaded") {
          // Replay the create when there is no usable signed URL (first attempt, resume, or a
          // failed upload). The stored key makes the replay return the SAME item and job.
          const needsCreate =
            draft.upload_state === "failed" ||
            !draft.server_item_id ||
            !draft.server_job_id ||
            !uploadUrlsRef.current.has(itemId);
          if (needsCreate) {
            const outcome = await createOnServer(itemId);
            if (outcome !== "started") return;
          }

          if (!onlineRef.current) {
            updateItem(itemId, (it) =>
              it.status === "done" ? it : { ...it, status: "queued" },
            );
            return;
          }

          const uploaded = await uploadOnServer(itemId);
          if (!uploaded) return;
        }

        draft = itemsRef.current.find((d) => d.item_id === itemId);
        if (!draft || !draft.server_item_id || !draft.server_job_id) {
          updateItem(itemId, (it) =>
            withJobFailed(it, "internal", "The draft has no server job id."),
          );
          return;
        }
        await pollJob(itemId, draft.server_job_id, draft.server_item_id);
      } finally {
        pipelineInFlightRef.current.delete(itemId);
      }
    },
    [createOnServer, pollJob, updateItem, uploadOnServer],
  );

  // ---- capture --------------------------------------------------------------
  /**
   * Enqueue one capture.
   *
   * `cameraUri` is a real `takePictureAsync` result (E6-T2), or `undefined` for the mock path.
   * For a real capture the photo is persisted and described FIRST; only then is the draft
   * committed. That ordering is the E6-T5 invariant: a force-quit after the copy leaves a
   * photo on disk and a resumable draft, and a copy that fails leaves neither — never a draft
   * pointing at a file that is not there. (The window between the copy and the commit can
   * strand one unreferenced file on disk; it is never a lost draft, and a retake reuses the
   * same `<item_id>` path.) The draft is always committed BEFORE any network call, so the
   * photo description and its idempotency key survive a crash mid-create.
   */
  const capture = useCallback(
    async (
      mode: "single" | "batch",
      batchIndex?: number,
      cameraUri?: string,
      shutterAt?: string,
    ): Promise<CaptureResult> => {
      const id = newItemId();

      // Mock mode keeps the demo colours; a real capture records where its bytes live and
      // what they are, so the live create never has to guess (and never sends the fixture).
      let seed: DraftCaptureSeed = {};
      if (cameraUri) {
        const descriptor = await prepareCapturedPhoto(cameraUri, id);
        seed = {
          capture_source: "camera",
          source_uri: descriptor.uri,
          photo_content_type: descriptor.content_type,
          photo_byte_size: descriptor.byte_size,
          photo_sha256: descriptor.source_sha256,
          photo_filename: descriptor.filename,
        };
      }

      if (hasApi) {
        // E6-T4: the shutter instant is the start of `prettify_latency_ms`. It is passed in
        // from the screen (taken before `takePictureAsync`), so the camera's own capture time
        // is part of the measurement. A caller that cannot supply one falls back to "now",
        // which understates by the camera time but never invents a start in the past.
        const item = createDraftItem(mode, batchIndex, id, {
          ...seed,
          shutter_at: shutterAt ?? new Date().toISOString(),
        });
        commit([item, ...itemsRef.current]);
        if (!onlineRef.current) return { quotaExceeded: false, itemId: id };

        const outcome = await createOnServer(id);
        if (outcome === "started") void runLivePipeline(id);
        return { quotaExceeded: outcome === "quota", itemId: id };
      }

      // ---- mock mode (unchanged) ----
      track("upload_started", {
        item_id: id,
        source: "camera",
        capture_mode: mode,
        ...(mode === "batch" && batchIndex !== undefined
          ? { batch_index: batchIndex }
          : {}),
      });

      const completedCount = itemsRef.current.filter(
        (it) => it.status === "done" && !it.blocked_by_quota,
      ).length;

      if (!isPro && completedCount >= MOCK_FREE_TIER_ITEM_LIMIT) {
        // Hard wall interacts with the draft, NOT the camera: the photo is saved.
        // Publish the mock plan's real numbers as data; the paywall renders these instead of
        // a hardcoded "3 free items" string (CONTRACTS §8 — clients never own the limit).
        setQuota({
          plan: "free",
          limit: MOCK_FREE_TIER_ITEM_LIMIT,
          used: completedCount,
          remaining: Math.max(0, MOCK_FREE_TIER_ITEM_LIMIT - completedCount),
        });
        const item = createDraftItem(mode, batchIndex, id, seed);
        item.blocked_by_quota = true;
        commit([item, ...itemsRef.current]);
        return { quotaExceeded: true, itemId: id };
      }

      const item = createDraftItem(mode, batchIndex, id, seed);
      commit([item, ...itemsRef.current]);
      if (onlineRef.current) void runMockPipeline(id);
      return { quotaExceeded: false, itemId: id };
    },
    [isPro, commit, createOnServer, runLivePipeline, runMockPipeline],
  );

  const retry = useCallback(
    (itemId: string): void => {
      updateItem(itemId, (it) => retryDraft(it, hasApi));
      if (!onlineRef.current) return;
      if (hasApi) void runLivePipeline(itemId);
      else void runMockPipeline(itemId);
    },
    [runLivePipeline, runMockPipeline, updateItem],
  );

  const patchAttributes = useCallback(
    async (
      itemId: string,
      patch: Partial<ItemAttributes>,
      fieldsTouched?: number,
    ): Promise<void> => {
      const current = itemsRef.current.find((it) => it.item_id === itemId);
      if (!current || !current.attributes) {
        throw new Error("item has no attributes to patch");
      }
      const prevAttrs = current.attributes;
      const merged: ItemAttributes = { ...prevAttrs, ...patch };
      // The server caps `colors` at three; the old multi-select did not.
      const nextAttrs: ItemAttributes = { ...merged, colors: capColors(merged.colors) };
      updateItem(itemId, (it) => ({ ...it, attributes: nextAttrs }));

      if (!hasApi) {
        await delay(250); // simulated PATCH round-trip (mock mode only)
      }

      if (simulatePatchFailureRef.current) {
        // Rollback the optimistic update and surface the failure to the caller.
        simulatePatchFailureRef.current = false;
        setSimulatePatchFailureState(false);
        updateItem(itemId, (it) => ({ ...it, attributes: prevAttrs }));
        throw new Error("simulated_offline_patch_failure");
      }

      if (hasApi) {
        const serverItemId = current.server_item_id;
        if (!serverItemId) {
          updateItem(itemId, (it) => ({ ...it, attributes: prevAttrs }));
          throw new ApiError(
            0,
            "invalid_request",
            "This item has no server id yet; wait for the upload to finish.",
          );
        }
        try {
          const saved = await api.patchAttributes(serverItemId, nextAttrs, fieldsTouched);
          // The server is authoritative about what it stored.
          updateItem(itemId, (it) => ({ ...it, attributes: saved }));
        } catch (err) {
          updateItem(itemId, (it) => ({ ...it, attributes: prevAttrs }));
          throw err;
        }
        return;
      }
    },
    [updateItem],
  );

  const requestOnModel = useCallback(
    async (itemId: string, modelCard: string): Promise<void> => {
      if (hasApi) {
        // LIVE: call the real route. It is 501 (not implemented) for Pro and 402
        // (plan_required) for everyone else today; either way the honest answer is "not
        // available yet" — NOT a simulated `ready` with a `mock://` URL.
        const draft = itemsRef.current.find((it) => it.item_id === itemId);
        if (!draft) return;
        const serverItemId = draft.server_item_id;
        if (!serverItemId) {
          updateItem(itemId, (it) => ({
            ...it,
            on_model_state: "not_requested",
            on_model_error:
              "This item has not reached the server yet. Wait for it to finish processing, then try again.",
          }));
          return;
        }
        updateItem(itemId, (it) => ({
          ...it,
          on_model_state: "rendering",
          vton_status: "running",
          on_model_error: undefined,
        }));
        try {
          await api.requestOnModel(serverItemId);
          // A 2xx means the server accepted the enqueue. Keep the slot as rendering; there is
          // no polling route in this client yet, so it never claims a render that does not exist.
          updateItem(itemId, (it) => ({
            ...it,
            on_model_state: "rendering",
            vton_status: "running",
            on_model_error: undefined,
          }));
        } catch (err) {
          updateItem(itemId, (it) => ({
            ...it,
            on_model_state: "not_requested",
            // Not `failed`: that would render the §6 vton_rejected copy, which is the wrong
            // story for "the feature is not available yet".
            vton_status: "queued",
            vton_reason_code: undefined,
            on_model_error: onModelFailureMessage(err),
          }));
        }
        return;
      }

      // MOCK (unchanged): simulate a render, including its deterministic failure.
      updateItem(itemId, (it) => ({
        ...it,
        on_model_state: "rendering",
        vton_status: "running",
      }));
      await delay(1500);
      if (simulateVtonFail(itemId)) {
        updateItem(itemId, (it) => ({
          ...it,
          on_model_state: "not_requested",
          vton_status: "failed",
          vton_reason_code: "vton_rejected",
        }));
        return;
      }
      updateItem(itemId, (it) => ({
        ...it,
        on_model_state: "ready",
        vton_status: "done",
        on_model_urls: [`mock://onmodel/${itemId}/${modelCard}`],
      }));
    },
    [updateItem],
  );

  const upgradeToPro = useCallback((variant: "a" | "b" | "c"): void => {
    if (hasApi) return; // Only a server usage read can change the live plan.
    setIsPro(true);
    // `subscription_started` is written server-side from the Stripe webhook in live mode; the
    // client must not emit it. Mock mode still demonstrates the funnel event.
    track("subscription_started", {
      plan: "pro",
      paywall_variant: variant,
      amount_cents: 4900,
      currency: "usd",
    });
    // A successful (mock) upgrade clears any quota-blocked drafts so they can process.
    itemsRef.current
      .filter((it) => it.blocked_by_quota)
      .forEach((it) => {
        updateItem(it.item_id, (d) => ({ ...d, blocked_by_quota: false }));
        void runMockPipeline(it.item_id);
      });
  }, [runMockPipeline, updateItem]);

  const toggleSimulatePatchFailure = useCallback((): void => {
    const next = !simulatePatchFailureRef.current;
    simulatePatchFailureRef.current = next;
    setSimulatePatchFailureState(next);
  }, []);

  const setOnline = useCallback(
    (next: boolean): void => {
      onlineRef.current = next;
      setOnlineState(next);
      if (next) {
        // Reconnect: live mode skips terminal `failed` jobs (`nextLiveStep` -> "none"); mock
        // mode keeps retrying its simulated failures.
        itemsRef.current.forEach((it) => {
          if (!shouldResumeOnReconnect(it, hasApi)) return;
          if (hasApi) void runLivePipeline(it.item_id);
          else void runMockPipeline(it.item_id);
        });
      }
    },
    [runLivePipeline, runMockPipeline],
  );

  const removeItem = useCallback(
    (itemId: string): void => {
      // Delete the staged original alongside the draft. The photo lives in the durable
      // directory (E6-T2), so nothing evicts it — without this, every Remove leaks a
      // full-resolution JPEG forever. `removeCapturedPhoto` is guarded (only a file directly
      // under `captures/`) and never throws, so it cannot block the removal or surface an
      // error for a discard the seller already confirmed.
      const removed = itemsRef.current.find((it) => it.item_id === itemId);
      void removeCapturedPhoto(removed?.source_uri);
      commit(itemsRef.current.filter((it) => it.item_id !== itemId));
    },
    [commit],
  );

  const [usageRevision, setUsageRevision] = useState(0);
  const refreshUsage = useCallback(() => setUsageRevision((v) => v + 1), []);
  useEffect(() => {
    if (!hasApi) return;
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") refreshUsage();
    });
    return () => listener.remove();
  }, [refreshUsage]);

  // ---- usage bootstrap (live mode only) ------------------------------------
  // `GET /v1/usage` is the only source for the plan; the server, not a constant, decides
  // whether the caller is Pro. Advisory: a failure must not stop the draft queue loading.
  useEffect(() => {
    if (!hasApi || !auth.ready) return;
    let active = true;
    void (async () => {
      try {
        const usage = await api.getUsage();
        if (active) {
          setIsPro(usage.plan === "pro");
          // The seller's own ceiling, not a constant: a Starter/Pro account reads its own
          // `items_included` / `items_used` (CONTRACTS §8).
          setQuota(quotaFromUsage(usage));
        }
      } catch {
        // Leave the default (Free) and let the queue proceed.
      }
    })();
    return () => {
      active = false;
    };
  }, [auth.ready, auth.subject, usageRevision]);

  // ---- load + resume on mount ----------------------------------------------
  // `auth.ready` flips after the first paint. The ref keeps that transition from loading and
  // resuming the queue twice in mock mode (where `hasApi` is false and this effect does not
  // wait on auth at all).
  const didLoadRef = useRef(false);
  useEffect(() => {
    if (didLoadRef.current) return;
    if (hasApi && !auth.ready) return;
    didLoadRef.current = true;
    let active = true;
    void (async () => {
      const loaded = await loadDraftItems();
      if (!active) return;
      // A capture can commit while the disk read is in flight. Overwriting with `loaded` would
      // drop that draft (the photo bytes survive, the row pointing at them does not), so merge
      // by `item_id` and keep anything the seller captured during the load.
      commit(mergeLoadedDrafts(itemsRef.current, loaded));
      // Resume any job interrupted by a force-quit (never lose a photo). Only the persisted
      // rows are resumed; a capture committed above already started its own pipeline.
      loaded.forEach((it) => {
        if (it.blocked_by_quota) return;
        if (hasApi) {
          // Server ids -> the two GETs; no ids -> replay the stored idempotency key.
          if (nextLiveStep(it) !== "none") void runLivePipeline(it.item_id);
        } else if (it.status === "queued" || it.status === "running") {
          void runMockPipeline(it.item_id);
        }
      });
    })();
    return () => {
      active = false;
    };
  }, [auth.ready, commit, runLivePipeline, runMockPipeline]);

  const value: DraftsState = {
    items,
    getCurrentItems,
    subscribeItemChanges,
    isPro,
    mockExportUsage,
    getMockExportUsage,
    recordMockExport,
    online,
    quota,
    refreshUsage,
    simulatePatchFailure,
    capture,
    retry,
    patchAttributes,
    requestOnModel,
    upgradeToPro,
    toggleSimulatePatchFailure,
    setOnline,
    removeItem,
  };

  return (
    <DraftsContext.Provider value={value}>{children}</DraftsContext.Provider>
  );
}

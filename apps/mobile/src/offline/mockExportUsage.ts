/**
 * Illustrative, install-local demo usage only. Never read/write this record in
 * live mode, never derive a subscription or real quota from it, and never
 * include user IDs, draft IDs, photos or server values.
 */
export const MOCK_EXPORT_LIMIT = 3;
export const MOCK_EXPORT_USAGE_KEY = "snaplist.demo.export-count.v1";

export type MockExportUsage =
  | { status: "loading" | "unavailable"; used: null }
  | { status: "ready"; used: number };
export type MockExportRecordResult = "recorded" | "limit" | "unavailable";

interface LocalDemoStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export function parseMockExportUsage(raw: string | null): MockExportUsage {
  if (raw === null) return { status: "ready", used: 0 };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { status: "unavailable", used: null };
    }
    const value = parsed as { version?: unknown; used?: unknown };
    if (Object.keys(value).length !== 2 || value.version !== 1 || typeof value.used !== "number" ||
        !Number.isSafeInteger(value.used) || value.used < 0 || value.used > MOCK_EXPORT_LIMIT) {
      return { status: "unavailable", used: null };
    }
    return { status: "ready", used: value.used };
  } catch {
    return { status: "unavailable", used: null };
  }
}

/** One provider-local counter; serializes completed simulations, not billing. */
export function createMockExportCounter(store: LocalDemoStore) {
  let usage: MockExportUsage = { status: "loading", used: null };
  let loading: Promise<void> | null = null;
  let writing = false;
  const listeners = new Set<() => void>();
  const publish = (next: MockExportUsage) => {
    usage = next;
    listeners.forEach(listener => listener());
  };
  return {
    snapshot: () => usage,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    load(): Promise<void> {
      if (!loading) {
        loading = (async () => {
          try {
            publish(parseMockExportUsage(await store.getItem(MOCK_EXPORT_USAGE_KEY)));
          } catch {
            publish({ status: "unavailable", used: null });
          }
        })();
      }
      return loading;
    },
    async record(): Promise<MockExportRecordResult> {
      if (usage.status !== "ready" || writing) return "unavailable";
      if (usage.used >= MOCK_EXPORT_LIMIT) return "limit";
      const next = usage.used + 1;
      writing = true;
      try {
        // Report simulated completion only after the local write succeeds.
        await store.setItem(MOCK_EXPORT_USAGE_KEY, JSON.stringify({ version: 1, used: next }));
        publish({ status: "ready", used: next });
        return "recorded";
      } catch {
        // A failed/ambiguous write must not reset or bypass the local cap.
        publish({ status: "unavailable", used: null });
        return "unavailable";
      } finally {
        writing = false;
      }
    },
  };
}

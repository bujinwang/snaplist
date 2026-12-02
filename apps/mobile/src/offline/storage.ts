/**
 * Local persistence for the draft queue (E6-T5).
 *
 * A captured photo must NEVER be lost (E6-T5 DoD), so the queue is written to
 * durable on-device storage on every change. `expo-file-system` is a real
 * dependency of this app (17.0.1 — the version Expo 51 already resolves) and is
 * imported statically so Metro can resolve it at build time. The previous
 * attempt used a dynamic `require`, reached through `globalThis`, which Metro
 * could not resolve, threw at runtime and was swallowed by a `catch` — that
 * silently degraded persistence to a backend React Native does not have, so the
 * queue looked fine for a session and vanished on force-quit.
 *
 * Backends, in this order:
 *   1. `expo-file-system` — one versioned JSON document in `documentDirectory`,
 *      which is app-private and survives process exit / force-quit. This is the
 *      backend that runs on a device.
 *   2. `localStorage` — web / react-native-web, where the expo-file-system shim
 *      reports `documentDirectory === null`.
 *   3. Nothing — on a platform with neither (a bare Node process), the queue
 *      still works but only for that session. It is deliberately NOT backed by a
 *      module-level cache: a silent pseudo-persistence would hide a broken
 *      backend during manual QA, which is the failure mode this module fixes.
 *
 * Writes are staged: the payload goes to `<file>.tmp` first and is then moved onto
 * the target with `moveAsync`, so a reader never observes a half-written document.
 * What a crash costs depends on how the platform implements that move, and it is
 * **not the same on both**:
 *
 *   - Android implements the move as `renameTo`, a real atomic replace. A crash at
 *     worst loses the newest snapshot; the previous document stays intact.
 *   - iOS deletes the target and then renames the temporary file onto it, as two
 *     steps. A crash between them leaves the target deleted and the new snapshot
 *     still sitting in `<file>.tmp`. The read path recovers exactly that case: when
 *     no document exists at the target it reads the fixed `<file>.tmp` name instead,
 *     in memory only, and returns it if it is a well-formed snapshot. So the window
 *     costs a save-and-reload round trip, not the photo.
 *
 * Staged, then — not atomic on both platforms; the iOS window is closed on the read
 * side rather than by the write being atomic.
 *
 * Saves are serialized onto a module-level promise chain, so concurrent callers
 * cannot interleave inside the shared `.tmp` path and the last call's payload is
 * the last one on disk.
 *
 * The two backends are mutually exclusive, not complementary: a native build has
 * the file system and no `localStorage`, web has `localStorage` and no
 * `documentDirectory`. So a failed file-system write is not "recovered" by
 * `localStorage` — it is recovered, if at all, from whatever staging left on disk:
 * the previous document, or the `.tmp` holding the snapshot the failed move never
 * renamed. Both are read back by the loader below.
 *
 * Why a single JSON document and not SQLite: the queue is one ordered array that
 * is read once on mount and rewritten whole on every mutation, so a schema, a
 * migration path and a second native module buy nothing measurable here —
 * `expo-sqlite` is deliberately NOT a dependency. Everything storage-specific
 * stays behind `loadDraftItems` / `saveDraftItems`, so a table-based store can be
 * swapped in later without touching `DraftsProvider`.
 *
 * The API used below is the legacy promise API (`documentDirectory`,
 * `getInfoAsync`, `readAsStringAsync`, `writeAsStringAsync`, `moveAsync`) — that
 * is what expo-file-system 17 / SDK 51 exposes. The `File` / `Directory` classes
 * are SDK 52+ and must not be used here.
 *
 * KEYING AND IDENTITY (E6-T1) — a deliberate decision, not an oversight. The queue
 * lives under one key, `snaplist.drafts.v1`, NOT under a per-subject key.
 *
 *   - Before E6-T1 the anonymous subject changed on every launch on native, so a
 *     per-subject key would have orphaned the queue on each relaunch — the exact
 *     "never lose a captured photo" failure E6-T5 exists to prevent. With the
 *     identity now durable (`src/auth/sessionStorage.ts`), the subject is stable
 *     for the life of an install, so the single key no longer splits a seller's
 *     own drafts.
 *   - The only remaining path that changes the subject on one device is an
 *     explicit sign-out. Drafts are device-local photos the seller has not yet
 *     exported; keeping them is the E6-T5 DoD, and discarding them would be a
 *     worse surprise than a signed-out seller still seeing the photos on their
 *     own phone.
 *   - Re-keying would require migrating this document and would break the
 *     `snaplist.drafts.v1` contract pinned in `test/storage-contract.test.mjs`,
 *     for a case (two subjects sharing one phone's local queue) that is not in
 *     v1's threat model. If sign-out ever needs to hide prior drafts, that is a
 *     deliberate follow-up with a migration, not a silent key change.
 */

import * as FileSystem from "expo-file-system";

import { DraftItem } from "../lib/types";

const STORAGE_KEY = "snaplist.drafts.v1";

/**
 * Tail of the save chain. Every `saveDraftItems` call appends to it, so writes
 * land in call order even though the callers do not await.
 */
let saveQueue: Promise<void> = Promise.resolve();

/**
 * Absolute `file://` URI of the draft document, or `null` when the file system
 * is unavailable (web, or a build where the native module is not linked).
 * `documentDirectory` is typed `string | null` and already ends with a slash.
 */
function getDraftFilePath(): string | null {
  const dir = FileSystem.documentDirectory;
  if (!dir) return null;
  return `${dir}${STORAGE_KEY}.json`;
}

function getLocalStorage(): Storage | null {
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (ls) return ls;
  } catch {
    // ignore — not available (e.g. bare Node)
  }
  return null;
}

function isDraftArray(value: unknown): value is DraftItem[] {
  return Array.isArray(value);
}

/**
 * Reads one document and returns it only if it is a well-formed draft snapshot.
 *
 * Returns null when the bytes parse but are not a draft array, so the caller can
 * fall through to the next candidate; a parse failure throws and is caught by the
 * caller. Both read sites below share this one path so their validation cannot
 * drift apart — two copies of "parse, check, return" is how one of them ends up
 * missing a check.
 */
async function readDraftSnapshot(filePath: string): Promise<DraftItem[] | null> {
  const raw = await FileSystem.readAsStringAsync(filePath);
  const parsed: unknown = JSON.parse(raw);
  return isDraftArray(parsed) ? parsed : null;
}

/**
 * Loads the persisted draft queue.
 *
 * Tries the file system, then `localStorage`; the first backend that yields a
 * structurally valid draft array wins. A corrupt or unreadable payload is
 * skipped rather than thrown — a launch must never be blocked by bad bytes.
 *
 * A failed path lookup is treated as "this platform has no file backend": the
 * read continues to `localStorage` and, if that has nothing, returns an empty
 * array. Resolving the path can throw when the native module is not linked, and
 * this runs on the launch path (`DraftsProvider` awaits it on mount), so it must
 * not be able to reject.
 *
 * @returns The persisted drafts, or an empty array when nothing is stored.
 */
export async function loadDraftItems(): Promise<DraftItem[]> {
  // The lookup is guarded on its own, not folded into the read/parse try below:
  // if it throws there is no document to talk about, so that catch's reasoning
  // ("corrupt or unreadable") would not apply. Same shape as persist().
  let path: string | null = null;
  try {
    path = getDraftFilePath();
  } catch {
    // no file backend on this platform
  }
  if (path) {
    try {
      const info = await FileSystem.getInfoAsync(path);
      if (info.exists) {
        const snapshot = await readDraftSnapshot(path);
        if (snapshot) return snapshot;
        // The target exists but is unusable. The `.tmp` is deliberately NOT consulted
        // here: a leftover belongs to some failed write and can predate the target, so
        // promoting it would resurrect a stale snapshot — and would also hide "the
        // document is corrupt" from every caller upstream. Fall through instead.
      } else {
        // No document at the target. On iOS the move is remove-then-rename, so a crash
        // between the two leaves the newest snapshot in `<path>.tmp` and nothing at the
        // target; without this the queue reads back empty and, on native, that snapshot
        // is simply gone. Only the fixed `.tmp` name is considered — same name `persist`
        // writes — so there is no "which temporary file is newest" question to get wrong.
        //
        // The promotion is in memory only: the file is read, never moved, renamed,
        // deleted or written back. It stays on disk until the next successful save
        // consumes it, which is also what keeps a failed promotion free of side effects.
        const tmpPath = `${path}.tmp`;
        const tmpInfo = await FileSystem.getInfoAsync(tmpPath);
        if (tmpInfo.exists) {
          const promoted = await readDraftSnapshot(tmpPath);
          if (promoted) return promoted;
        }
      }
    } catch {
      // corrupt or unreadable — fall through to other backends
    }
  }

  const ls = getLocalStorage();
  if (ls) {
    const raw = ls.getItem(STORAGE_KEY);
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isDraftArray(parsed)) return parsed;
      } catch {
        // corrupt entry — ignore
      }
    }
  }

  return [];
}

/**
 * Writes one snapshot to whichever backend this platform has.
 *
 * Never rejects: every backend failure is caught, because a persistence problem
 * must not surface as an unhandled rejection in a fire-and-forget caller.
 *
 * @param payload Serialized draft queue.
 */
async function persist(payload: string): Promise<void> {
  // The path lookup is guarded separately, not folded into the write/move try below: if it
  // throws there is no document on disk to talk about, so that catch's reasoning ("the previous
  // document is still on disk") would not apply. Catching it here is what makes `never rejects`
  // a structural fact instead of a property of today's platform support.
  let path: string | null = null;
  try {
    path = getDraftFilePath();
  } catch {
    // no file backend on this platform
  }
  if (path) {
    const tmpPath = `${path}.tmp`;
    try {
      await FileSystem.writeAsStringAsync(tmpPath, payload);
      await FileSystem.moveAsync({ from: tmpPath, to: path });
      return;
    } catch {
      // Which document survives here is platform-dependent, and the older version of
      // this comment claimed more than the code delivers. Android: the failed rename
      // leaves the previous document intact, so falling through is right. iOS: if the
      // delete inside `moveAsync` succeeded and the rename did not, the previous
      // document is already gone and only `<path>.tmp` holds anything — which the read
      // path does recover, but only while nothing exists at the target. What staging
      // guarantees on both platforms is that the target was never half-written. Fall
      // through.
    }
  }

  const ls = getLocalStorage();
  if (ls) {
    try {
      ls.setItem(STORAGE_KEY, payload);
      return;
    } catch {
      // quota or unavailable — session-only
    }
  }
  // No durable backend on this platform: the queue keeps working for the
  // session, but a process exit loses it. Reached only by a bare Node process,
  // i.e. never on a device build.
}

/**
 * Persists the whole draft queue, overwriting the previous snapshot.
 *
 * The snapshot is written to `<file>.tmp` and then moved onto the target, so an
 * interrupted write cannot leave a truncated document behind. The move replaces
 * an existing target instead of copying it.
 *
 * Saves are serialized against each other through a module-level promise chain:
 * callers (see `DraftsProvider`, which does not await) would otherwise interleave
 * inside the single shared `.tmp` path and an older snapshot could land last. The
 * chain is ordered, so the last call's payload is the last one on disk. The queue
 * survives a rejection of the previous entry, although `persist` never rejects.
 *
 * The two backends are mutually exclusive **by platform**, not by fallback order: a
 * native build has the file system and no `localStorage`, web has `localStorage` and
 * no `documentDirectory`. `persist` still walks them in sequence, so a file-system
 * failure does fall through and attempt `localStorage` — that attempt simply never
 * succeeds on native, where there is no `localStorage` to write to. What a device
 * reads back after a failed write therefore depends on whether the target survived
 * it: on Android the previous document is still there and is read, on iOS only
 * `<path>.tmp` remains and the read path promotes that.
 *
 * Were a platform ever to have both backends, the new payload would land in
 * `localStorage` while the file stayed authoritative for reads — `loadDraftItems`
 * tries the file first and does not compare the two. That split is unreachable
 * today; it is spelled out so the mutual-exclusion claim above is not mistaken for
 * a property of the code.
 *
 * Never rejects once it returns: the path lookup and every backend failure are
 * caught. `JSON.stringify` runs synchronously before the write is enqueued, so an
 * unserialisable snapshot throws at the call site instead of rejecting.
 *
 * Note for callers that update in-memory state before calling this
 * (`DraftsProvider` does): a throw leaves memory ahead of disk.
 *
 * @param items Complete draft queue — this is a snapshot, not a delta.
 * @returns A promise for the queued write (and therefore for every write queued
 *     before it).
 */
export function saveDraftItems(items: DraftItem[]): Promise<void> {
  const payload = JSON.stringify(items);
  const run = (): Promise<void> => persist(payload);
  // Both handlers are the same: a failure earlier in the chain must not drop
  // this snapshot.
  saveQueue = saveQueue.then(run, run);
  return saveQueue;
}

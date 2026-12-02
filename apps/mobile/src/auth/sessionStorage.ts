/**
 * Durable anonymous identity — E6-T1.
 *
 * ADR-003 says the anonymous user is a real identity from the first photo, and that it is
 * converted in place (same user id) when the seller later identifies. Both halves need the
 * identity to outlive the process. Two things therefore have to be durable on a device:
 *
 *   1. **The Supabase session (live mode).** supabase-js defaults `persistSession` to `true`
 *      but persists through `localStorage`, which React Native does not provide; when the
 *      storage medium is missing it silently falls back to an in-memory adapter. The symptom is
 *      exactly the bug this ticket fixes: `getSession()` returns null on every launch, the app
 *      calls `signInAnonymously()` again, and the seller gets a brand-new `anon_<uuid>` — and
 *      therefore a brand-new item list, draft quota and analytics subject — on every relaunch.
 *      The fix is the `storage` adapter exported here, passed to `createClient`.
 *   2. **The local fallback identity (mock mode, or a live launch that could not reach the
 *      auth server).** There is no server session to remember it, so the id is written to the
 *      same durable store under `ANONYMOUS_SUBJECT_KEY` and read back on the next launch.
 *
 * Why `@react-native-async-storage/async-storage` rather than the `expo-file-system` document
 * `offline/storage.ts` uses: this is one small string written once per install, and the module
 * is already required for Supabase's own session, so there is exactly one identity store
 * instead of two that can disagree. It is durable on every platform we ship: a native
 * key-value store on iOS/Android, and on web its own shim over `localStorage` — the very
 * backend supabase-js used before this change, under the same key, so web does not move.
 * The write is a single `setItem`, which is the platform's atomic unit for one key; there is
 * no multi-file staging to get wrong, unlike the draft queue.
 *
 * The import is static, for the reason `offline/storage.ts` documents at length: a runtime
 * lookup Metro cannot resolve throws, the throw is caught somewhere, and persistence silently
 * degrades to a backend the platform does not have. A missing native module now throws at
 * startup, which is the honest failure — a launch that silently mints a new identity every
 * time is worse than one that does not start.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";

/**
 * Key of the local fallback identity. Versioned because the payload is a JSON document and a
 * future shape change must be able to tell old bytes from new ones (`parseStoredSubject`
 * rejects any other version and regenerates rather than guessing).
 */
export const ANONYMOUS_SUBJECT_KEY = "snaplist.anon-subject.v1";

/**
 * The subset of AsyncStorage this module and supabase-js use. Declared structurally so tests
 * can drive a plain fake without importing the native module, and so the Supabase `storage`
 * option accepts the adapter without a cast.
 */
export interface SessionKeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/**
 * Handed to `createClient({ auth: { storage } })`. On native this is the real key-value
 * store; on web the library's shim delegates to `window.localStorage`, which is where the
 * session already lived, so existing web sessions are picked up rather than orphaned.
 */
export const supabaseSessionStorage: SessionKeyValueStore = AsyncStorage;

/**
 * The analytics/API subject for an identity (ADR-003): `anon_<uuid>` before identification,
 * `usr_<uuid>` after. The uuid is the auth user id and does NOT change on identification — only
 * the prefix does — which is why the same row keeps its items, jobs and quota across the
 * conversion. Kept in one place so the two composition sites cannot drift.
 */
export function subjectFor(userId: string, isAnonymous: boolean): string {
  return `${isAnonymous ? "anon" : "usr"}_${userId}`;
}

/** On-disk shape. `version` is literal `1`; bump it if the shape ever changes. */
interface StoredSubject {
  version: 1;
  user_id: string;
  /** `false` once the seller has identified; the id itself does not change (ADR-003). */
  is_anonymous: boolean;
}

export interface LocalSubject {
  /** The bare uuid — no `anon_`/`usr_` prefix. The caller composes the subject string. */
  userId: string;
  isAnonymous: boolean;
  /** `stored` when read back from durable storage, `generated` on a true first launch. */
  source: "stored" | "generated";
}

/**
 * Any RFC 4122-shaped uuid. Deliberately not pinned to version 4: Supabase may hand out a
 * different version one day, and the only thing validation needs to establish is "this is a
 * plausible id and not arbitrary bytes someone left in the key".
 */
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Returns the stored identity, or null when the key is absent, unparseable, the wrong version,
 * or not uuid-shaped.
 *
 * Never throws: this runs on the launch path, and a corrupt entry must degrade to "first
 * launch" rather than block the app. It deliberately does NOT try to salvage a partially
 * valid document — a subject we cannot fully trust is worse than a fresh one, because two
 * devices (or two launches) could disagree about who the seller is.
 */
function parseStoredSubject(raw: string | null): Omit<LocalSubject, "source"> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const doc = parsed as { version?: unknown; user_id?: unknown; is_anonymous?: unknown };
    if (doc.version !== 1) return null;
    if (typeof doc.user_id !== "string" || !UUID_SHAPE.test(doc.user_id)) return null;
    // Absent flag reads as anonymous: never claim an identity that has not been established.
    return { userId: doc.user_id, isAnonymous: doc.is_anonymous !== false };
  } catch {
    return null;
  }
}

/**
 * Writes the fallback identity. Never rejects.
 *
 * A failed write costs durability on the *next* launch, not this session: the caller keeps the
 * id it was given. This is awaited before the auth provider flips `ready`, so a rejection here
 * would hang the app behind the "Signing in…" screen — the same reasoning as
 * `saveDraftItems` never rejecting.
 */
export async function saveSubject(
  store: SessionKeyValueStore,
  userId: string,
  isAnonymous: boolean,
): Promise<void> {
  const doc: StoredSubject = { version: 1, user_id: userId, is_anonymous: isAnonymous };
  try {
    await store.setItem(ANONYMOUS_SUBJECT_KEY, JSON.stringify(doc));
  } catch {
    // Storage unavailable / quota / read-only: session-only identity. Nothing to do — the
    // caller must not lose the id it already generated over this.
  }
}

/**
 * Single-flight cache for the process. The auth provider resolves this once on mount, but
 * React can mount the effect twice (StrictMode, Fast Refresh). Without this, two concurrent
 * resolutions would both read "empty", both generate, and both write — and the id held in
 * memory could differ from the id left on disk, so the *next* launch would pick the other one
 * and orphan everything captured under the first. One promise means one id per process.
 *
 * `rememberLocalSubject` replaces it when the identity deliberately changes (identification,
 * sign-out), so the next resolution returns the id the user is now using instead of this
 * process's old one.
 */
let pendingResolution: Promise<LocalSubject> | null = null;

async function resolveOnce(
  store: SessionKeyValueStore,
  generate: () => string,
): Promise<LocalSubject> {
  let stored: Omit<LocalSubject, "source"> | null = null;
  try {
    stored = parseStoredSubject(await store.getItem(ANONYMOUS_SUBJECT_KEY));
  } catch {
    // A read failure is indistinguishable from "nothing stored" for our purposes; fall
    // through and generate. The write below will repair the key if it can.
  }
  if (stored) return { ...stored, source: "stored" };

  const userId = generate();
  await saveSubject(store, userId, true);
  return { userId, isAnonymous: true, source: "generated" };
}

/**
 * Reads the stored identity WITHOUT generating one, for the launch path to ask "has this install
 * ever had an identity?" before deciding whether minting a new anonymous user is safe.
 *
 * `resolveLocalSubject` cannot answer that question: it generates on a miss, and a caller that
 * only wanted to look would silently create the id it was checking for. Returns null on absent /
 * corrupt / wrong-version bytes, the same degradation as `parseStoredSubject`. Never throws.
 */
export async function peekLocalSubject(
  store: SessionKeyValueStore,
): Promise<Omit<LocalSubject, "source"> | null> {
  try {
    return parseStoredSubject(await store.getItem(ANONYMOUS_SUBJECT_KEY));
  } catch {
    return null;
  }
}

/**
 * Resolves the local fallback identity for this install: the stored one when there is a valid
 * document, otherwise a freshly generated anonymous id which is written back before returning.
 *
 * Never rejects, and is single-flight for the life of the process — a relaunch is a new
 * process and therefore re-reads the store. `generate` is injected so the "exactly one id on
 * first launch" property can be asserted without stubbing the uuid module.
 *
 * @param store Durable key-value store (`supabaseSessionStorage` in the app).
 * @param generate Produces a fresh bare uuid.
 */
export function resolveLocalSubject(
  store: SessionKeyValueStore,
  generate: () => string,
): Promise<LocalSubject> {
  if (!pendingResolution) {
    pendingResolution = resolveOnce(store, generate);
  }
  return pendingResolution;
}

/**
 * Records an identity the app has just switched to (mock identification, or sign-out), so the
 * in-process resolution and the durable copy agree from here on.
 *
 * The cache is replaced, not merely invalidated: a later `resolveLocalSubject` must return the
 * id the user is now using, and re-reading could race the write below. The id itself is stable
 * across identification (ADR-003 — only the `anon_`/`usr_` prefix changes), which is why the
 * caller passes the *same* uuid in that case; sign-out passes a new one.
 *
 * Never rejects, for the same reason as `saveSubject`.
 */
export function rememberLocalSubject(
  store: SessionKeyValueStore,
  userId: string,
  isAnonymous: boolean,
): Promise<void> {
  pendingResolution = Promise.resolve({ userId, isAnonymous, source: "stored" });
  return saveSubject(store, userId, isAnonymous);
}

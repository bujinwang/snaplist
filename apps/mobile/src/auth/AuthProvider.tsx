/**
 * Auth provider — E6-T1.
 *
 * First launch signs in *anonymously* (ADR-003): a seller can capture and export before any
 * email is asked for. When Supabase env is configured we use `@supabase/supabase-js`; otherwise
 * we run a mock anonymous session so the app is fully usable (and every screen renders) in mock
 * mode.
 *
 * The client is created only when `hasSupabase` is true, so mock mode never constructs one.
 *
 * Session durability (E6-T1). supabase-js persists through `localStorage` by default, which
 * React Native does not provide, so without an explicit `storage` adapter it falls back to
 * memory and the anonymous subject is re-created on every launch — a new `anon_<uuid>`, a new
 * item list, a new quota. `./sessionStorage` supplies the AsyncStorage-backed adapter (and the
 * durable fallback subject mock mode needs), and both resolution paths below go through it.
 *
 * `getSession()` is the source of truth for a live session: it reads the persisted session
 * from that adapter without a network round trip, and its user carries `is_anonymous`, which
 * decides the `anon_`/`usr_` prefix (ADR-003 — same user id either way, the prefix follows the
 * account state). When there is no stored session and anonymous sign-in cannot reach the
 * server, we fall back to the durable local subject instead of minting a fresh one, so a
 * launch without network does not silently orphan the drafts captured under the old identity.
 *
 * Every await here is guarded: this effect gates the `ready` flag, and a rejection would leave
 * the app on the "Signing in…" screen forever.
 */

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { config, hasSupabase } from "../lib/env";
import { uuidv4 } from "../lib/uuid";
import { configureAnalytics } from "../lib/analytics";
import { configureApiAuth } from "../lib/api";
import {
  peekLocalSubject,
  rememberLocalSubject,
  resolveLocalSubject,
  saveSubject,
  subjectFor,
  supabaseSessionStorage,
  type LocalSubject,
} from "./sessionStorage";

function createSupabaseClient(): SupabaseClient | null {
  if (!hasSupabase) return null;
  try {
    return createClient(config.supabaseUrl, config.supabaseAnonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        // Without this, `persistSession` is a no-op on native (no `localStorage`) and the
        // anonymous user is re-created on every launch — the bug E6-T1 fixes. On web the
        // adapter delegates to `localStorage` under the same key supabase-js used before, so
        // existing sessions are read back rather than orphaned.
        storage: supabaseSessionStorage,
      },
    });
  } catch {
    return null;
  }
}

/**
 * The local fallback identity: the durable subject if this install has one, else a fresh uuid
 * which is written before it is returned. Never rejects (see `./sessionStorage`).
 */
async function resolveLocalIdentity(): Promise<LocalSubject> {
  return resolveLocalSubject(supabaseSessionStorage, uuidv4);
}

/**
 * The identity to render, plus the local copy to refresh when it came from Supabase.
 *
 * A Supabase user (persisted or freshly minted) is written back to the durable fallback store,
 * so an offline next launch shows the same id and the same anonymous flag. When Supabase could
 * not answer, the durable fallback identity is used as-is — the offline relaunch that used to
 * mint a new `anon_<uuid>`.
 */
interface ResolvedIdentity {
  subject: string;
  userId: string;
  isAnon: boolean;
  /** Present when the id came from Supabase; used to refresh the local fallback copy. */
  persist: { userId: string; isAnon: boolean } | null;
}

/**
 * Resolves the identity for this launch.
 *
 * `getSession()` is used, not `getUser()`: it reads the session from the AsyncStorage adapter
 * and hydrates its user locally, with no server round trip. `getUser()` would need the network,
 * so an offline relaunch would see "no user" and mint a duplicate anonymous user — the very
 * bug this ticket fixes. The session's user carries `is_anonymous`, which decides the
 * `anon_`/`usr_` prefix (ADR-003: the id does not change on identification, only the prefix).
 *
 * `signInAnonymously()` runs only when there is genuinely no stored session — a first launch
 * against a reachable server, which is what ADR-003 wants: a real `auth.users` row from the
 * first photo. If it fails (offline), the durable local identity is the fallback.
 *
 * Never rejects — every await is guarded, because the caller gates `ready` on this.
 */
async function resolveIdentity(client: SupabaseClient | null): Promise<ResolvedIdentity> {
  if (client) {
    try {
      const existing = await client.auth.getSession();
      const user = existing.data.session?.user;
      if (user) {
        // `is_anonymous` is optional on the type; absent means "not known to be anonymous",
        // which is the safer reading once a session exists.
        const isAnon = user.is_anonymous === true;
        return {
          subject: subjectFor(user.id, isAnon),
          userId: user.id,
          isAnon,
          persist: { userId: user.id, isAnon },
        };
      }

      // No live session, but this install may still have a durable identity: the previous
      // launch's session expired or was revoked (refresh token expired, or the anonymous user
      // was cleaned up server-side). Minting a NEW anonymous user here would give the seller a
      // new item list and a new quota, and `persist` would overwrite the stored id — the exact
      // "new identity every launch" bug this ticket fixes, just on a different trigger. Continue
      // as the stored seller; the first `/v1` call from `local_dev` resolves by user id, and a
      // deployment with real JWT auth re-establishes the session on the next successful sign-in.
      const stored = await peekLocalSubject(supabaseSessionStorage);
      if (stored) {
        return {
          subject: subjectFor(stored.userId, stored.isAnonymous),
          userId: stored.userId,
          isAnon: stored.isAnonymous,
          persist: null,
        };
      }

      // A genuine first launch against a reachable server: create the real `auth.users` row
      // ADR-003 wants, so items and quota belong to it from the first photo.
      const anon = await client.auth.signInAnonymously();
      if (anon.data.user && !anon.error) {
        const anonUser = anon.data.user;
        return {
          subject: subjectFor(anonUser.id, true),
          userId: anonUser.id,
          isAnon: true,
          persist: { userId: anonUser.id, isAnon: true },
        };
      }
    } catch {
      // Offline, or the auth server rejected the call: fall through to the local identity.
    }
  }

  const local = await resolveLocalIdentity();
  return {
    subject: subjectFor(local.userId, local.isAnonymous),
    userId: local.userId,
    isAnon: local.isAnonymous,
    persist: null,
  };
}

export interface AuthState {
  ready: boolean;
  /** `anon_<uuid>` before signup, `usr_<uuid>` after identity. Never an email. */
  subject: string;
  userId: string | null;
  getCurrentUserId: () => string | null;
  isAnon: boolean;
  /**
   * The Supabase access token for `Authorization: Bearer ...`, or null when there is no
   * session (mock mode, or a deployment without Supabase). The live API client calls this per
   * request so a refreshed token is picked up.
   */
  getAccessToken: () => Promise<string | null>;
  signInWithMagicLink: (email: string) => Promise<void>;
  signInWithApple: () => Promise<void>;
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within <AuthProvider>");
  return ctx;
}

/**
 * Mock identification (no Supabase). ADR-003's rule is that identification converts the
 * existing user in place, so this keeps the current id and only flips the prefix — the mock
 * item list and quota carry over exactly as they would against a real `updateUser`.
 */
function mockIdentify(current: string | null): { subject: string; userId: string; isAnon: boolean } {
  const id = current ?? uuidv4();
  return { subject: subjectFor(id, false), userId: id, isAnon: false };
}

export function AuthProvider(props: { children: React.ReactNode }): JSX.Element {
  const { children } = props;
  const [ready, setReady] = useState(false);
  const [subject, setSubject] = useState("anon_unknown");
  const [userId, setUserId] = useState<string | null>(null);
  const [isAnon, setIsAnon] = useState(true);
  const clientRef = useRef<SupabaseClient | null>(null);
  const sessionIdRef = useRef<string>(uuidv4());
  /**
   * Mirrors `userId` for the API auth source and the sign-in callbacks, whose closures outlive
   * a render — a sign-in must extend the *current* identity, not one captured at mount.
   */
  const userIdRef = useRef<string | null>(null);
  const getCurrentUserId = useCallback(() => userIdRef.current, []);

  const getAccessToken = useCallback(async (): Promise<string | null> => {
    const client = clientRef.current;
    if (!client) return null;
    try {
      const { data } = await client.auth.getSession();
      return data.session?.access_token ?? null;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      const client = createSupabaseClient();
      clientRef.current = client;
      const identity = await resolveIdentity(client);

      // Keep the durable fallback copy current when Supabase answered. Awaited before `ready`
      // so a live session that could not be written is at least known to be unrecoverable
      // offline on the next launch, rather than silently racing the first render. The write
      // itself never rejects.
      if (identity.persist) {
        await saveSubject(
          supabaseSessionStorage,
          identity.persist.userId,
          identity.persist.isAnon,
        );
      }

      if (!active) return;
      userIdRef.current = identity.userId;
      setSubject(identity.subject);
      setUserId(identity.userId);
      setIsAnon(identity.isAnon);
      configureAnalytics({ subject: identity.subject, sessionId: sessionIdRef.current });
      // Hand the API layer a live view of the identity. Done before `ready` flips so no live
      // request can be made with an unconfigured auth source.
      configureApiAuth({
        getAccessToken,
        getUserId: () => userIdRef.current,
      });
      setReady(true);
    })();
    return () => {
      active = false;
    };
  }, [getAccessToken]);

  /**
   * Switches the rendered identity AND makes it the durable fallback one, so the next launch
   * starts from where this one left off instead of from whatever was stored before.
   *
   * The write is fire-and-forget: it never rejects (see `./sessionStorage`), and the user must
   * not wait on storage for an action they just took.
   */
  const applyIdentity = (next: { subject: string; userId: string; isAnon: boolean }): void => {
    userIdRef.current = next.userId;
    setSubject(next.subject);
    setUserId(next.userId);
    setIsAnon(next.isAnon);
    configureAnalytics({ subject: next.subject, sessionId: sessionIdRef.current });
    void rememberLocalSubject(supabaseSessionStorage, next.userId, next.isAnon);
  };

  const signInWithMagicLink = async (email: string): Promise<void> => {
    const client = clientRef.current;
    if (client) {
      await client.auth.signInWithOtp({ email });
      return;
    }
    applyIdentity(mockIdentify(userIdRef.current));
  };

  const signInWithApple = async (): Promise<void> => {
    const client = clientRef.current;
    if (client) {
      await client.auth.signInWithOAuth({ provider: "apple" });
      return;
    }
    applyIdentity(mockIdentify(userIdRef.current));
  };

  const signInWithGoogle = async (): Promise<void> => {
    const client = clientRef.current;
    if (client) {
      await client.auth.signInWithOAuth({ provider: "google" });
      return;
    }
    applyIdentity(mockIdentify(userIdRef.current));
  };

  const signOut = async (): Promise<void> => {
    const client = clientRef.current;
    if (client) await client.auth.signOut();
    // A deliberate identity change (unlike identification, which keeps the id): start a fresh
    // anonymous seller and persist that id, so the next launch continues as them.
    const id = uuidv4();
    applyIdentity({ subject: subjectFor(id, true), userId: id, isAnon: true });
  };

  const value: AuthState = {
    ready,
    subject,
    userId,
    getCurrentUserId,
    isAnon,
    getAccessToken,
    signInWithMagicLink,
    signInWithApple,
    signInWithGoogle,
    signOut,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

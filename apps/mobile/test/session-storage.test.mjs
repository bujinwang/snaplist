/**
 * Durable anonymous identity — E6-T1.
 *
 * The bug: on native, supabase-js had no storage adapter, fell back to memory, and every
 * relaunch minted a new `anon_<uuid>` — new items, new quota, new analytics subject. Mock mode
 * had the same defect with no session at all. This file pins the *persistence logic* that fixes
 * both, running the REAL compiled `src/auth/sessionStorage.ts` against controllable stores.
 *
 * WHAT THIS PROVES
 *   - a stored subject is read back instead of regenerated (the relaunch property);
 *   - a first launch generates exactly one id and writes it before returning;
 *   - a corrupt, wrong-version, or non-uuid document degrades to a fresh id instead of
 *     throwing (the launch path must never block on bad bytes);
 *   - a storage backend that throws on read or write still yields a usable identity;
 *   - identification keeps the id and only flips the prefix (ADR-003), and the new state is
 *     what the next launch reads;
 *   - `subjectFor` is the single composition rule both call sites use.
 *
 * WHAT THIS CANNOT PROVE
 *   A device-level force-quit. That the native AsyncStorage module is actually linked and that
 *   iOS/Android flush the write to disk is a device/emulator concern (the same one
 *   `expo export` is the manual gate for, per docs/HANDOFF-mobile.md). What is proven here is
 *   that the code path that decides "stored vs generated" is correct and that it runs against
 *   the storage adapter the app passes to `createClient`.
 *
 * HOW IT RUNS
 *   `sessionStorage.ts` imports AsyncStorage statically (deliberately — see the module header),
 *   so a plain `require` of the compiled file would load the native module. A scratch
 *   `node_modules/@react-native-async-storage/async-storage` double is written and the module
 *   is required from there, so the real module under test is exercised while the dependency is
 *   replaced exactly as the app would resolve it. `static-guards.test.mjs` pins that the import
 *   in `src/` stays static.
 *
 *   The module holds a module-level single-flight cache, so a fresh instance is required per
 *   test — reusing one would let a cached identity leak across cases and hide a regression.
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

const scratch = mkdtempSync(join(tmpdir(), "snaplist-session-storage-"));
const compiledPath = join(scratch, "auth", "sessionStorage.js");
const doubleDir = join(scratch, "node_modules", "@react-native-async-storage", "async-storage");

execFileSync(
  process.execPath,
  [
    nodeRequire.resolve("typescript/bin/tsc"),
    join("src", "auth", "sessionStorage.ts"),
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

/**
 * The real module's only dependency is AsyncStorage. The double is a plain in-memory map with
 * the three methods the adapter contract names; the module never touches anything else on it.
 * `mode` switches the failure shapes the interesting cases need.
 */
mkdirSync(doubleDir, { recursive: true });
writeFileSync(
  join(doubleDir, "package.json"),
  `${JSON.stringify({ name: "@react-native-async-storage/async-storage", version: "0.0.0-test", main: "index.js" }, null, 2)}\n`,
);
writeFileSync(
  join(doubleDir, "index.js"),
  `// Written by apps/mobile/test/session-storage.test.mjs.
const state = {
  map: new Map(),
  mode: "ok", // "ok" | "throwRead" | "throwWrite"
  calls: [],
};
const AsyncStorage = {
  async getItem(key) {
    state.calls.push(["getItem", key]);
    if (state.mode === "throwRead") throw new Error("getItem: forced failure");
    return state.map.has(key) ? state.map.get(key) : null;
  },
  async setItem(key, value) {
    state.calls.push(["setItem", key, value]);
    if (state.mode === "throwWrite") throw new Error("setItem: forced failure");
    state.map.set(key, String(value));
  },
  async removeItem(key) {
    state.calls.push(["removeItem", key]);
    state.map.delete(key);
  },
};
module.exports = { __esModule: true, default: AsyncStorage, __state: state };
`,
);

const storageDouble = nodeRequire(join(doubleDir, "index.js"));
const state = storageDouble.__state;

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const KEY = "snaplist.anon-subject.v1";
const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";

function resetDouble() {
  state.map.clear();
  state.mode = "ok";
  state.calls.length = 0;
}

/**
 * A fresh module instance per test — it holds a process-level single-flight cache. The shared
 * double's map is cleared too, so a test starts from an empty device.
 */
function freshStorage() {
  resetDouble();
  return reloadStorage();
}

/**
 * A new module instance over the SAME double data. This models a relaunch: the process (and
 * therefore the in-memory single-flight cache) is gone, the device storage is not.
 */
function reloadStorage() {
  delete nodeRequire.cache[nodeRequire.resolve(compiledPath)];
  return nodeRequire(compiledPath);
}

/** A deterministic generator that hands out a new uuid per call and counts them. */
function countingGenerator() {
  const ids = [UUID_A, UUID_B, "33333333-3333-4333-8333-333333333333"];
  let index = 0;
  const generate = () => {
    const id = ids[index];
    index += 1;
    if (!id) throw new Error("generator exhausted — more ids were generated than expected");
    return id;
  };
  generate.count = () => index;
  return generate;
}

/** A store backed by an in-memory map, independent of the module double. */
function fakeStore(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    map,
    getItem: async (key) => (map.has(key) ? map.get(key) : null),
    setItem: async (key, value) => {
      map.set(key, String(value));
    },
    removeItem: async (key) => {
      map.delete(key);
    },
  };
}

const TIMEOUT = 5000;

// ---------------------------------------------------------------------------------------------
// The relaunch property: a stored subject is reused, never regenerated
// ---------------------------------------------------------------------------------------------

test("stored_subject_is_read_back_not_regenerated", { timeout: TIMEOUT }, async () => {
  const storage = freshStorage();
  state.map.set(KEY, JSON.stringify({ version: 1, user_id: UUID_A, is_anonymous: true }));
  const generate = countingGenerator();

  const resolved = await storage.resolveLocalSubject(storage.supabaseSessionStorage, generate);

  assert.deepEqual(
    { userId: resolved.userId, isAnonymous: resolved.isAnonymous, source: resolved.source },
    { userId: UUID_A, isAnonymous: true, source: "stored" },
  );
  assert.equal(generate.count(), 0, "a stored subject must not trigger generation");
  assert.equal(
    state.map.get(KEY),
    JSON.stringify({ version: 1, user_id: UUID_A, is_anonymous: true }),
    "a read must not rewrite the stored document",
  );
});

test("stored_identified_subject_keeps_usr_state", { timeout: TIMEOUT }, async () => {
  // ADR-003: identification keeps the id and flips the flag. A relaunch after identification
  // must render `usr_<same id>`, not fall back to anonymous.
  const storage = freshStorage();
  state.map.set(KEY, JSON.stringify({ version: 1, user_id: UUID_A, is_anonymous: false }));

  const resolved = await storage.resolveLocalSubject(storage.supabaseSessionStorage, () => UUID_B);

  assert.equal(resolved.userId, UUID_A, "the id must survive identification");
  assert.equal(resolved.isAnonymous, false);
  assert.equal(storage.subjectFor(resolved.userId, resolved.isAnonymous), `usr_${UUID_A}`);
});

test("first_launch_generates_exactly_one_and_writes_it", { timeout: TIMEOUT }, async () => {
  const storage = freshStorage();
  const generate = countingGenerator();

  const resolved = await storage.resolveLocalSubject(storage.supabaseSessionStorage, generate);

  assert.equal(resolved.source, "generated");
  assert.equal(resolved.userId, UUID_A);
  assert.equal(resolved.isAnonymous, true);
  assert.equal(generate.count(), 1, "first launch must generate exactly one id");
  assert.equal(
    state.map.get(KEY),
    JSON.stringify({ version: 1, user_id: UUID_A, is_anonymous: true }),
    "the generated id must be on disk before the caller sees it",
  );
  // The write has to precede the return: a crash right after this resolves must still leave a
  // stored identity for the next launch. `calls` is ordered, so this is the whole proof.
  assert.deepEqual(state.calls[0], ["getItem", KEY]);
  assert.deepEqual(state.calls[1], ["setItem", KEY, JSON.stringify({ version: 1, user_id: UUID_A, is_anonymous: true })]);
});

test("second_resolution_in_one_process_returns_the_same_id", { timeout: TIMEOUT }, async () => {
  // React can mount the effect twice (StrictMode / Fast Refresh). Two resolutions must not
  // produce two ids, or the in-memory subject and the on-disk one can disagree.
  const storage = freshStorage();
  const generate = countingGenerator();

  const first = await storage.resolveLocalSubject(storage.supabaseSessionStorage, generate);
  const second = await storage.resolveLocalSubject(storage.supabaseSessionStorage, generate);

  assert.equal(first.userId, second.userId);
  assert.equal(generate.count(), 1, "the single-flight cache must prevent a second generation");
});

test("concurrent_resolutions_share_one_generation", { timeout: TIMEOUT }, async () => {
  const storage = freshStorage();
  const generate = countingGenerator();

  const [a, b] = await Promise.all([
    storage.resolveLocalSubject(storage.supabaseSessionStorage, generate),
    storage.resolveLocalSubject(storage.supabaseSessionStorage, generate),
  ]);

  assert.equal(a.userId, b.userId);
  assert.equal(generate.count(), 1, "two concurrent resolutions must still generate one id");
});

// ---------------------------------------------------------------------------------------------
// Degradation: bad bytes must never block the launch
// ---------------------------------------------------------------------------------------------

test("absent_store_generates_a_fresh_subject", { timeout: TIMEOUT }, async () => {
  const storage = freshStorage();
  const generate = countingGenerator();

  const resolved = await storage.resolveLocalSubject(storage.supabaseSessionStorage, generate);

  assert.equal(resolved.source, "generated");
  assert.equal(resolved.userId, UUID_A);
});

test("corrupt_documents_degrade_to_a_fresh_subject", { timeout: TIMEOUT }, async () => {
  // Each payload is a shape a real store could hold after a partial write, a version bump, or
  // a key collision with something else. All must generate rather than throw.
  const payloads = [
    { label: "unparseable", raw: "{not json" },
    { label: "null-literal", raw: "null" },
    { label: "array", raw: "[]" },
    { label: "wrong-version", raw: JSON.stringify({ version: 2, user_id: UUID_A }) },
    { label: "missing-version", raw: JSON.stringify({ user_id: UUID_A }) },
    { label: "non-uuid-id", raw: JSON.stringify({ version: 1, user_id: "not-a-uuid" }) },
    { label: "empty-id", raw: JSON.stringify({ version: 1, user_id: "" }) },
    { label: "numeric-id", raw: JSON.stringify({ version: 1, user_id: 12345 }) },
  ];

  for (const { label, raw } of payloads) {
    const storage = freshStorage();
    state.map.set(KEY, raw);
    const generate = countingGenerator();

    let resolved;
    try {
      resolved = await storage.resolveLocalSubject(storage.supabaseSessionStorage, generate);
    } catch (error) {
      assert.fail(`a corrupt store must not throw (${label}): ${error && error.message}`);
    }

    assert.equal(resolved.source, "generated", `corrupt payload must regenerate (${label})`);
    assert.equal(resolved.userId, UUID_A, `the fresh id must be used (${label})`);
    assert.equal(
      state.map.get(KEY),
      JSON.stringify({ version: 1, user_id: UUID_A, is_anonymous: true }),
      `the corrupt payload must be repaired in place (${label})`,
    );
  }
});

test("read_failure_still_yields_an_identity", { timeout: TIMEOUT }, async () => {
  const storage = freshStorage();
  state.mode = "throwRead";

  let resolved;
  try {
    resolved = await storage.resolveLocalSubject(storage.supabaseSessionStorage, countingGenerator());
  } catch (error) {
    assert.fail(`a throwing read must not reject: ${error && error.message}`);
  }

  assert.equal(resolved.userId, UUID_A);
  assert.equal(resolved.source, "generated");
});

test("write_failure_does_not_lose_the_in_memory_identity", { timeout: TIMEOUT }, async () => {
  // A read-only or full store costs durability on the NEXT launch, not this one. The caller
  // must still get a usable id; rejecting here would hang the app behind "Signing in…".
  const storage = freshStorage();
  state.mode = "throwWrite";

  let resolved;
  try {
    resolved = await storage.resolveLocalSubject(storage.supabaseSessionStorage, countingGenerator());
  } catch (error) {
    assert.fail(`a throwing write must not reject: ${error && error.message}`);
  }

  assert.equal(resolved.userId, UUID_A);
  assert.equal(state.map.has(KEY), false, "nothing could be written, and that is tolerated");
});

// ---------------------------------------------------------------------------------------------
// Identification and sign-out change what the next launch reads
// ---------------------------------------------------------------------------------------------

test("remembering_identification_flips_the_flag_and_keeps_the_id", { timeout: TIMEOUT }, async () => {
  const storage = freshStorage();
  // First launch: anonymous UUID_A.
  const first = await storage.resolveLocalSubject(storage.supabaseSessionStorage, countingGenerator());
  assert.equal(first.userId, UUID_A);

  // Identification in mock mode keeps the id (ADR-003), flips the flag, and persists both.
  await storage.rememberLocalSubject(storage.supabaseSessionStorage, first.userId, false);

  // A relaunch is a new process over the same device storage.
  const relaunch = reloadStorage();
  const next = await relaunch.resolveLocalSubject(relaunch.supabaseSessionStorage, countingGenerator());

  assert.equal(next.userId, UUID_A, "identification must not change the id");
  assert.equal(next.isAnonymous, false);
  assert.equal(next.source, "stored");
});

test("remembering_sign_out_persists_the_new_id", { timeout: TIMEOUT }, async () => {
  const storage = freshStorage();
  await storage.resolveLocalSubject(storage.supabaseSessionStorage, countingGenerator());

  // Sign-out deliberately starts a fresh seller.
  await storage.rememberLocalSubject(storage.supabaseSessionStorage, UUID_B, true);

  const relaunch = reloadStorage();
  const next = await relaunch.resolveLocalSubject(relaunch.supabaseSessionStorage, countingGenerator());
  assert.equal(next.userId, UUID_B);
  assert.equal(next.isAnonymous, true);
});

test("remembering_updates_the_in_process_cache", { timeout: TIMEOUT }, async () => {
  const storage = freshStorage();
  await storage.resolveLocalSubject(storage.supabaseSessionStorage, countingGenerator());

  await storage.rememberLocalSubject(storage.supabaseSessionStorage, UUID_B, true);
  const sameProcess = await storage.resolveLocalSubject(storage.supabaseSessionStorage, countingGenerator());

  assert.equal(sameProcess.userId, UUID_B, "a later resolution must see the switched identity");
});

// ---------------------------------------------------------------------------------------------
// subjectFor — the one composition rule
// ---------------------------------------------------------------------------------------------

test("subjectFor_composes_the_adr_003_prefixes", { timeout: TIMEOUT }, async () => {
  const storage = freshStorage();
  assert.equal(storage.subjectFor(UUID_A, true), `anon_${UUID_A}`);
  assert.equal(storage.subjectFor(UUID_A, false), `usr_${UUID_A}`);
  // The same id, two prefixes: identification converts in place (ADR-003).
  assert.equal(storage.subjectFor(UUID_A, true).slice(5), storage.subjectFor(UUID_A, false).slice(4));
});

// ---------------------------------------------------------------------------------------------
// The adapter handed to createClient is the durable store
// ---------------------------------------------------------------------------------------------

test("supabaseSessionStorage_delegates_to_the_async_storage_module", { timeout: TIMEOUT }, async () => {
  // This is what makes `persistSession` real on native: the object passed as
  // `auth.storage` must be the AsyncStorage module, not a wrapper that swallows writes.
  const storage = freshStorage();
  await storage.supabaseSessionStorage.setItem("sb-test-auth-token", "session-json");
  assert.equal(state.map.get("sb-test-auth-token"), "session-json");
  assert.equal(await storage.supabaseSessionStorage.getItem("sb-test-auth-token"), "session-json");
  await storage.supabaseSessionStorage.removeItem("sb-test-auth-token");
  assert.equal(state.map.has("sb-test-auth-token"), false);
});

test("saveSubject_writes_the_documented_shape", { timeout: TIMEOUT }, async () => {
  // A plain store (not the module double), so this pins the payload independently of how the
  // adapter resolves.
  const storage = freshStorage();
  const store = fakeStore();

  await storage.saveSubject(store, UUID_A, false);

  assert.deepEqual(JSON.parse(store.map.get(KEY)), {
    version: 1,
    user_id: UUID_A,
    is_anonymous: false,
  });
});

test("resolveLocalSubject_accepts_any_structural_store", { timeout: TIMEOUT }, async () => {
  // The store is an injected port, not a hard dependency: this is what lets the app pass
  // AsyncStorage and a test pass a map.
  const storage = freshStorage();
  const store = fakeStore({ [KEY]: JSON.stringify({ version: 1, user_id: UUID_B, is_anonymous: true }) });

  const resolved = await storage.resolveLocalSubject(store, () => UUID_A);
  assert.equal(resolved.userId, UUID_B);
  assert.equal(resolved.source, "stored");
});

// ---------------------------------------------------------------------------------------------
// supabase-js actually restores through the adapter
// ---------------------------------------------------------------------------------------------

test("supabase_js_restores_a_session_through_the_adapter", { timeout: TIMEOUT }, async () => {
  // The reason `storage:` is passed to createClient at all: with it, a session already on the
  // device is read back and `getUser()` reports the same anonymous user; without it, RN's lack
  // of localStorage sends supabase-js to an in-memory adapter and the user is re-created. This
  // runs the real library against the same adapter contract the app passes, so it pins the
  // wiring rather than our own parser.
  const { createClient } = nodeRequire("@supabase/supabase-js");
  const store = fakeStore();
  const storageKey = "sb-snaplist-auth-token";
  await store.setItem(
    storageKey,
    JSON.stringify({
      access_token: "access-token-value",
      refresh_token: "refresh-token-value",
      token_type: "bearer",
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: {
        id: UUID_A,
        is_anonymous: true,
        app_metadata: {},
        user_metadata: {},
        aud: "authenticated",
        created_at: new Date().toISOString(),
      },
    }),
  );

  const client = createClient("http://localhost:54321", "test-anon-key", {
    auth: { persistSession: true, autoRefreshToken: false, storage: store, storageKey },
  });
  try {
    const { data, error } = await client.auth.getSession();
    assert.equal(error, null);
    assert.equal(data.session?.user.id, UUID_A, "the stored session must be restored, not re-created");
    assert.equal(data.session?.user.is_anonymous, true, "is_anonymous drives the anon_/usr_ prefix");
  } finally {
    client.auth.stopAutoRefresh();
  }
});

test("without_an_adapter_supabase_js_loses_the_session", { timeout: TIMEOUT }, async () => {
  // The regression E6-T1 fixes, pinned so the adapter's necessity is not just asserted in prose.
  // Node has no `localStorage`, exactly like React Native; supabase-js then falls back to an
  // in-memory adapter, so a session present on the device is invisible and the app would mint a
  // new anonymous user. Fixtures first: the adapter case above restored the SAME session.
  const { createClient } = nodeRequire("@supabase/supabase-js");
  assert.equal(typeof globalThis.localStorage, "undefined", "this case needs the RN-shaped environment");

  const store = fakeStore();
  const storageKey = "sb-snaplist-auth-token";
  await store.setItem(
    storageKey,
    JSON.stringify({
      access_token: "access-token-value",
      refresh_token: "refresh-token-value",
      token_type: "bearer",
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      user: {
        id: UUID_A,
        is_anonymous: true,
        app_metadata: {},
        user_metadata: {},
        aud: "authenticated",
        created_at: new Date().toISOString(),
      },
    }),
  );

  const client = createClient("http://localhost:54321", "test-anon-key", {
    auth: { persistSession: true, autoRefreshToken: false, storageKey },
  });
  try {
    const { data } = await client.auth.getSession();
    assert.equal(data.session, null, "without the adapter the persisted session is not found");
  } finally {
    client.auth.stopAutoRefresh();
  }
});

// ---------------------------------------------------------------------------------------------
// peekLocalSubject — the launch path's "does this install already have an identity?" probe
//
// resolveIdentity uses this to decide whether minting a new anonymous user is safe. If the probe
// generated on a miss, or reported a corrupt document as valid, the launch path would either
// create the id it was checking for or adopt bytes it cannot trust.
// ---------------------------------------------------------------------------------------------

test("peek_returns_the_stored_identity_without_generating", { timeout: TIMEOUT }, async () => {
  const storage = freshStorage();
  state.map.set(KEY, JSON.stringify({ version: 1, user_id: UUID_A, is_anonymous: false }));

  const peeked = await storage.peekLocalSubject(storage.supabaseSessionStorage);

  assert.deepEqual(peeked, { userId: UUID_A, isAnonymous: false });
  // A peek must not write: a launch that is only asking a question must not mint an id.
  assert.equal(
    state.calls.some((c) => c[0] === "setItem"),
    false,
    "peek must not write a generated identity",
  );
});

test("peek_returns_null_on_an_empty_device", { timeout: TIMEOUT }, async () => {
  const storage = freshStorage();
  assert.equal(await storage.peekLocalSubject(storage.supabaseSessionStorage), null);
  assert.equal(
    state.calls.some((c) => c[0] === "setItem"),
    false,
    "an empty device must stay empty after a peek",
  );
});

test("peek_rejects_corrupt_wrong_version_and_non_uuid_bytes", { timeout: TIMEOUT }, async () => {
  for (const raw of [
    "not json at all",
    JSON.stringify({ version: 2, user_id: UUID_A, is_anonymous: true }),
    JSON.stringify({ version: 1, user_id: "not-a-uuid", is_anonymous: true }),
    JSON.stringify({ version: 1, is_anonymous: true }),
  ]) {
    const storage = freshStorage();
    state.map.set(KEY, raw);
    assert.equal(
      await storage.peekLocalSubject(storage.supabaseSessionStorage),
      null,
      `corrupt bytes must read as "no identity": ${raw}`,
    );
  }
});

test("peek_never_throws_when_the_store_throws", { timeout: TIMEOUT }, async () => {
  const storage = freshStorage();
  state.mode = "throwRead";
  assert.equal(await storage.peekLocalSubject(storage.supabaseSessionStorage), null);
});

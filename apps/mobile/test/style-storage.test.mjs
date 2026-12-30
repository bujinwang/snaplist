/** Executes the real compiled pure local adapter. All owner IDs/garments are synthetic. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const scratch = mkdtempSync(join(tmpdir(), "snaplist-style-storage-"));
try {
  execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "src/style/storage.ts",
    "--outDir", scratch, "--rootDir", "src", "--target", "es2020", "--module", "commonjs",
    "--strict", "--noUncheckedIndexedAccess", "--skipLibCheck"], { cwd: mobileRoot, stdio: "pipe" });
} catch (e) {
  rmSync(scratch, { recursive: true, force: true });
  throw e;
}
after(() => rmSync(scratch, { recursive: true, force: true }));
const { createLocalStyleStorage } = require(join(scratch, "style/storage.js"));
const A = "anon_11111111-1111-4111-8111-111111111111";
const B = "anon_22222222-2222-4222-8222-222222222222";
const key = (owner) => `snaplist.local-style.v1.${owner}`;

function demo(name = "Sample shirt") {
  return { wardrobe: [{ id: "demo-1", name, category: "top", color: "blue", warmth: 1,
    styles: ["casual"], occasions: ["work"], available: true }],
    profile: { preferredColors: ["blue"], preferredStyles: ["casual"], avoidColors: ["red"], budgetCad: 125.50 } };
}
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}
function setup() {
  const state = { ready: true, mode: "mock", subject: A, isAnon: true, epoch: "1" };
  const values = new Map();
  const calls = [];
  const faults = {};
  const store = {
    async getItem(k) {
      calls.push(["get", k]);
      if (faults.get) await faults.get();
      return values.get(k) ?? null;
    },
    async setItem(k, value) {
      calls.push(["set", k]);
      if (faults.set) await faults.set();
      values.set(k, value);
    },
    async removeItem(k) {
      calls.push(["remove", k]);
      if (faults.remove) await faults.remove();
      values.delete(k);
    },
  };
  const adapter = createLocalStyleStorage(store, () => state);
  function switchTo(subject) { state.subject = subject; state.epoch = String(Number(state.epoch) + 1); }
  return { state, switchTo, store, values, calls, faults, adapter };
}

const expectStatus = async (promise, status) => assert.equal((await promise).status, status);
const throwStore = async () => { throw new Error("private storage backend error should not escape"); };

test("missing is empty; round-trip exact safe snapshot across adapter instances; clear is explicit", async () => {
  const { adapter, values, store, state } = setup();
  await expectStatus(adapter.load(A), "empty");
  const original = demo();
  await expectStatus(adapter.save(A, original), "saved");
  const document = JSON.parse(values.get(key(A)));
  assert.deepEqual(document, { version: 1, owner: A, ...original });
  assert.equal(Object.hasOwn(document.profile, "traditions"), false);
  assert.equal(Object.hasOwn(document.profile, "favoriteCreators"), false);
  const fresh = createLocalStyleStorage(store, () => state);
  const loaded = await fresh.load(A);
  assert.equal(loaded.status, "loaded");
  assert.deepEqual(loaded.snapshot, original);
  loaded.snapshot.wardrobe[0].name = "Transient change";
  assert.deepEqual((await fresh.load(A)).snapshot, original);
  await expectStatus(fresh.clear(A), "cleared");
  await expectStatus(fresh.load(A), "empty");
  await expectStatus(fresh.clear(A), "cleared");
});

test("only ready matching mock anonymous subject, strict owner grammar and explicit epoch can call backing storage", async () => {
  const { adapter, state, calls } = setup();
  for (const owner of ["anon_unknown", "usr_11111111-1111-4111-8111-111111111111", B, ` ${A}`, [A], "", null]) {
    await expectStatus(adapter.load(owner), "blocked");
    await expectStatus(adapter.save(owner, demo()), "blocked");
    await expectStatus(adapter.clear(owner), "blocked");
  }
  for (const [field, value] of [["ready", false], ["mode", "live"], ["isAnon", false], ["epoch", ""], ["epoch", undefined]]) {
    const before = state[field];
    state[field] = value;
    await expectStatus(adapter.load(A), "blocked");
    await expectStatus(adapter.save(A, demo()), "blocked");
    await expectStatus(adapter.clear(A), "blocked");
    state[field] = before;
  }
  assert.deepEqual(calls, []);
});

test("owner namespaces do not cross-read, overwrite or clear on switching", async () => {
  const { adapter, values, switchTo, calls } = setup();
  await expectStatus(adapter.save(A, demo("Owner A shirt")), "saved");
  switchTo(B);
  await expectStatus(adapter.load(A), "blocked");
  await expectStatus(adapter.save(A, demo("Wrong write")), "blocked");
  await expectStatus(adapter.clear(A), "blocked");
  await expectStatus(adapter.load(B), "empty");
  await expectStatus(adapter.save(B, demo("Owner B shirt")), "saved");
  assert.equal((await adapter.load(B)).snapshot.wardrobe[0].name, "Owner B shirt");
  switchTo(A);
  assert.equal((await adapter.load(A)).snapshot.wardrobe[0].name, "Owner A shirt");
  await expectStatus(adapter.clear(A), "cleared");
  switchTo(B);
  assert.equal((await adapter.load(B)).snapshot.wardrobe[0].name, "Owner B shirt");
  assert.equal(values.size, 1);
  assert(calls.every(([, binding]) => binding === key(A) || binding === key(B)));
});

test("payload under wrong owner key is refused for read, overwrite and explicit clear", async () => {
  const { adapter, values, calls } = setup();
  const wrong = JSON.stringify({ version: 1, owner: B, ...demo("Foreign") });
  values.set(key(A), wrong);
  for (const action of [adapter.load(A), adapter.save(A, demo()), adapter.clear(A)]) {
    const result = await action;
    assert.deepEqual(result, { status: "owner_mismatch" });
  }
  assert.equal(values.get(key(A)), wrong);
  assert(calls.every(([method]) => method === "get"));
});

test("corrupt payloads are not overwritten or repaired silently; explicit clear recovers current key only", async () => {
  const { adapter, values } = setup();
  const valid = JSON.stringify({ version: 1, owner: A, ...demo() });
  const bad = ["{", "null", "[]", "{}", " " + valid, valid.replace('"version":1', '"version":2'),
    valid.replace('"version":1', '"version":1,"version":1'), valid.replace('"version":1', '"ver\\u0073ion":1,"version":1'),
    valid.replace('"id":"demo-1"', '"id":["demo-1"]'), valid.replace('"warmth":1', '"warmth":1.0'),
    valid.replace('"name":"Sample shirt"', '"name":"Sample shirt","image":"private.png"'),
    valid.replace('"budgetCad":125.5', '"budgetCad":125.5,"traditions":[]'), "x".repeat(3_000_001)];
  for (const raw of bad) {
    values.set(key(A), raw);
    assert.deepEqual(await adapter.load(A), { status: "corrupt" });
    await expectStatus(adapter.save(A, demo()), "corrupt");
    assert.equal(values.get(key(A)), raw);
    await expectStatus(adapter.clear(A), "cleared");
    assert.equal(values.has(key(A)), false);
  }
});

test("strict caller snapshots reject every unknown field and noncanonical values before storage read", async () => {
  const { adapter, calls } = setup();
  const mutations = [
    (s) => s.context = { location: "private" },
    (s) => s.profile.traditions = [], (s) => s.profile.favoriteCreators = ["Sample person"],
    (s) => s.wardrobe[0].styles.push("tradition:sample"), (s) => s.profile.preferredStyles.push(" Creator:sample"),
    (s) => s.profile.preferredStyles.push("CREATOR:sample"), (s) => s.wardrobe[0].occasions.push("religion:sample"),
    (s) => s.profile.preferredColors.push("culture:sample"),
    (s) => s.profile.budgetCad = -1, (s) => s.profile.budgetCad = Infinity, (s) => s.profile.budgetCad = NaN,
    (s) => s.profile.budgetCad = -0, (s) => s.profile.budgetCad = 1_000_001,
    (s) => s.wardrobe[0].id = ["demo-1"], (s) => s.wardrobe[0].name = "  shirt", (s) => s.wardrobe[0].color = "x\n",
    (s) => s.wardrobe[0].category = "unknown", (s) => s.wardrobe[0].available = "yes",
    (s) => s.wardrobe[0].warmth = -0, (s) => s.wardrobe[0].warmth = 4, (s) => s.wardrobe[0].warmth = "1",
    (s) => s.wardrobe[0].photo = "asset-private", (s) => s.wardrobe[0].occasions = ["a", "a"],
    (s) => s.wardrobe.push({ ...s.wardrobe[0] }), (s) => s.wardrobe.length = 2,
    (s) => s.wardrobe[Symbol("hidden")] = "hidden", (s) => s.wardrobe[0].styles.extra = true,
    (s) => Object.defineProperty(s.wardrobe[0], "name", { get() { throw Error("accessor must not run"); }, enumerable: true }),
    (s) => Object.defineProperty(s.profile.preferredColors, "0", { get() { throw Error("accessor must not run"); }, enumerable: true }),
    (s) => s.wardrobe[0].styles = Array.from({ length: 33 }, (_, i) => `tag${i}`),
    (s) => s.wardrobe = Array.from({ length: 1001 }, (_, i) => ({ ...s.wardrobe[0], id: `item${i}` })),
  ];
  for (const mutate of mutations) {
    const bad = demo();
    mutate(bad);
    await expectStatus(adapter.save(A, bad), "invalid");
  }
  assert.deepEqual(calls, []);
});

test("storage failure exposes no raw exception and does not repair/write; queue remains usable", async () => {
  const { adapter, faults, calls } = setup();
  faults.get = throwStore;
  assert.deepEqual(await adapter.load(A), { status: "storage_error" });
  assert.deepEqual(await adapter.save(A, demo()), { status: "storage_error" });
  assert.deepEqual(await adapter.clear(A), { status: "storage_error" });
  assert(calls.every(([method]) => method === "get"));
  delete faults.get;
  faults.set = throwStore;
  assert.deepEqual(await adapter.save(A, demo()), { status: "storage_error" });
  delete faults.set;
  await expectStatus(adapter.save(A, demo()), "saved");
  faults.remove = throwStore;
  assert.deepEqual(await adapter.clear(A), { status: "storage_error" });
  delete faults.remove;
  await expectStatus(adapter.clear(A), "cleared");
});

test("session getter failures block without touching storage", async () => {
  const { store, calls } = setup();
  const adapter = createLocalStyleStorage(store, () => { throw new Error("session unavailable"); });
  await expectStatus(adapter.load(A), "blocked");
  await expectStatus(adapter.save(A, demo()), "blocked");
  await expectStatus(adapter.clear(A), "blocked");
  assert.deepEqual(calls, []);
});

test("A→B→A change during read or queued dispatch never releases old payload or dispatches stale write", async () => {
  const { adapter, switchTo, faults, calls, values } = setup();
  await expectStatus(adapter.save(A, demo("Existing")), "saved");
  const started = deferred();
  const finish = deferred();
  faults.get = async () => { started.resolve(); await finish.promise; };
  calls.length = 0;
  const first = adapter.load(A);
  await started.promise;
  const queuedSave = adapter.save(A, demo("Stale queued"));
  const queuedClear = adapter.clear(A);
  switchTo(B); switchTo(A);
  finish.resolve();
  assert.deepEqual(await first, { status: "blocked" });
  await expectStatus(queuedSave, "blocked");
  await expectStatus(queuedClear, "blocked");
  assert.deepEqual(calls, [["get", key(A)]]);
  assert.equal(JSON.parse(values.get(key(A))).wardrobe[0].name, "Existing");
});

test("owner change during existing validation before save cannot dispatch storage mutation", async () => {
  const { adapter, faults, switchTo, calls } = setup();
  const started = deferred(); const finish = deferred();
  faults.get = async () => { started.resolve(); await finish.promise; };
  const saving = adapter.save(A, demo());
  await started.promise;
  switchTo(B);
  finish.resolve();
  await expectStatus(saving, "blocked");
  assert.deepEqual(calls, [["get", key(A)]]);
});

test("dispatched write on owner change remains bound to A key and reports blocked, never leaks into B", async () => {
  const { adapter, switchTo, faults, calls, values } = setup();
  const started = deferred(); const finish = deferred();
  faults.set = async () => { started.resolve(); await finish.promise; };
  const saving = adapter.save(A, demo("A dispatched"));
  await started.promise;
  switchTo(B);
  finish.resolve();
  await expectStatus(saving, "blocked");
  await expectStatus(adapter.load(B), "empty");
  assert.equal(JSON.parse(values.get(key(A))).wardrobe[0].name, "A dispatched");
  assert.deepEqual(calls, [["get", key(A)], ["set", key(A)], ["get", key(B)]]);
});

test("per-store per-owner queue spans wrappers; snapshots are frozen at invocation and read/clear order is deterministic", async () => {
  const { adapter, store, state, calls, faults } = setup();
  const other = createLocalStyleStorage(store, () => state);
  const gate = deferred(); const started = deferred(); let writes = 0;
  faults.set = async () => { if (++writes === 1) { started.resolve(); await gate.promise; } };
  const one = adapter.save(A, demo("First"));
  await started.promise;
  const source = demo("Second");
  const two = other.save(A, source);
  source.wardrobe[0].name = "Mutated caller";
  source.profile.preferredColors.push("green");
  const read = adapter.load(A);
  const clear = other.clear(A);
  const end = adapter.load(A);
  assert.deepEqual(calls, [["get", key(A)], ["set", key(A)]]);
  gate.resolve();
  await expectStatus(one, "saved");
  await expectStatus(two, "saved");
  assert.equal((await read).snapshot.wardrobe[0].name, "Second");
  assert.deepEqual((await read).snapshot.profile.preferredColors, ["blue"]);
  await expectStatus(clear, "cleared");
  await expectStatus(end, "empty");
  assert.deepEqual(calls.map(([method]) => method), ["get", "set", "get", "set", "get", "get", "remove", "get"]);
});

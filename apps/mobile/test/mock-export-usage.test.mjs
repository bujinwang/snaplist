/** Local demo usage is persistent, not a real entitlement or API contract. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const requireFromTest = createRequire(import.meta.url);
const scratch = mkdtempSync(join(tmpdir(), "snaplist-demo-usage-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
execFileSync(process.execPath, [
  requireFromTest.resolve("typescript/bin/tsc"),
  "src/offline/mockExportUsage.ts", "src/lib/radioKeyboard.ts", "--outDir", scratch, "--rootDir", "src",
  "--module", "commonjs", "--target", "es2020", "--strict", "--skipLibCheck",
], { cwd: root, stdio: "pipe" });
const { createMockExportCounter, parseMockExportUsage, MOCK_EXPORT_USAGE_KEY, MOCK_EXPORT_LIMIT } =
  requireFromTest(join(scratch, "offline", "mockExportUsage.js"));
const { radioKeyboard } = requireFromTest(join(scratch, "lib", "radioKeyboard.js"));

function memoryStore(raw = null) {
  let saved = raw;
  const writes = [];
  return {
    writes,
    async getItem(key) { assert.equal(key, MOCK_EXPORT_USAGE_KEY); return saved; },
    async setItem(key, value) { assert.equal(key, MOCK_EXPORT_USAGE_KEY); writes.push(value); saved = value; },
  };
}

test("fresh local demo counter waits for hydration, records three, then survives provider recreation", async () => {
  const store = memoryStore();
  const counter = createMockExportCounter(store);
  assert.equal(await counter.record(), "unavailable");
  await counter.load();
  assert.deepEqual(counter.snapshot(), { status: "ready", used: 0 });
  for (let n = 1; n <= MOCK_EXPORT_LIMIT; n++) {
    assert.equal(await counter.record(), "recorded");
    assert.deepEqual(counter.snapshot(), { status: "ready", used: n });
  }
  assert.equal(await counter.record(), "limit");
  assert.equal(store.writes.length, 3);
  const reloaded = createMockExportCounter(store);
  await reloaded.load();
  assert.deepEqual(reloaded.snapshot(), { status: "ready", used: 3 });
  assert.equal(await reloaded.record(), "limit");
  assert.equal(store.writes.length, 3);
});

test("corrupt, out-of-range or obsolete counter does not silently replenish demo cap", async () => {
  for (const raw of ["", "bad", "null", "[]", "{}", '{"version":2,"used":2}',
    '{"version":1,"used":-1}', '{"version":1,"used":4}', '{"version":1,"used":"2"}',
    '{"version":1,"used":1.5}', '{"version":1,"used":1,"extra":true}']) {
    assert.deepEqual(parseMockExportUsage(raw), { status: "unavailable", used: null });
    const store = memoryStore(raw);
    const counter = createMockExportCounter(store);
    await counter.load();
    assert.equal(await counter.record(), "unavailable");
    assert.deepEqual(store.writes, []);
  }
});

test("pending durable write does not report success and concurrent attempts cannot double record", async () => {
  let settle;
  let writes = 0;
  const store = {
    getItem: async () => '{"version":1,"used":2}',
    setItem: () => { writes++; return new Promise(resolve => { settle = resolve; }); },
  };
  const counter = createMockExportCounter(store);
  await counter.load();
  let finished = false;
  const pending = counter.record().then(result => { finished = true; return result; });
  assert.equal(finished, false);
  assert.equal(await counter.record(), "unavailable");
  assert.equal(counter.snapshot().used, 2);
  settle();
  assert.equal(await pending, "recorded");
  assert.equal(counter.snapshot().used, 3);
  assert.equal(await counter.record(), "limit");
  assert.equal(writes, 1);
});

test("unavailable read or failed write stays unavailable, not success or zero", async () => {
  const readFail = createMockExportCounter({ getItem: async () => { throw Error("read"); },
    setItem: async () => assert.fail("No write after read failure") });
  await readFail.load();
  assert.equal(await readFail.record(), "unavailable");
  const writeFail = createMockExportCounter({ getItem: async () => '{"version":1,"used":1}',
    setItem: async () => { throw Error("write"); } });
  await writeFail.load();
  assert.equal(await writeFail.record(), "unavailable");
  assert.deepEqual(writeFail.snapshot(), { status: "unavailable", used: null });
  assert.equal(await writeFail.record(), "unavailable");
});

test("live mode never initializes demo usage and mock completion is fenced after durable write", () => {
  const provider = readFileSync(join(root, "src/offline/DraftsProvider.tsx"), "utf8");
  const screen = readFileSync(join(root, "src/screens/Export.tsx"), "utf8");
  assert.match(provider, /hasApi \? null : createMockExportCounter\(AsyncStorage\)/);
  assert.match(provider, /if \(hasApi \|\| !mockExportCounter\) return "unavailable"/);
  assert.match(screen, /const recorded = await drafts\.recordMockExport\(\);\s*if \(!isLeaseCurrent\(lease\)\) return;/);
  assert.doesNotMatch(screen, /setExportCount/);
});

test("web radio keys ignore busy/Enter/repeated Space and wrap past disabled options", () => {
  const calls = [];
  const group = { querySelectorAll: () => choices };
  const choices = [false, true, false].map((disabled, idx) => ({
    getAttribute: () => disabled ? "true" : "false",
    closest: () => group,
    focus: () => calls.push(`focus-${idx}`),
    click: () => calls.push(`click-${idx}`),
  }));
  const event = (key, currentTarget, repeat = false) => ({
    key, currentTarget, repeat,
    preventDefault: () => calls.push("prevent"),
    stopPropagation: () => calls.push("stop"),
  });
  const select = () => calls.push("select");
  radioKeyboard(event("Enter", choices[0]), false, select);
  radioKeyboard(event(" ", choices[0]), true, select);
  assert.deepEqual(calls, []);
  radioKeyboard(event(" ", choices[0], true), false, select);
  assert.deepEqual(calls.splice(0), ["prevent", "stop"]);
  radioKeyboard(event(" ", choices[0]), false, select);
  assert.deepEqual(calls.splice(0), ["prevent", "stop", "select"]);
  radioKeyboard(event("ArrowRight", choices[0]), false, select);
  assert.deepEqual(calls.splice(0), ["prevent", "stop", "focus-2", "click-2"]);
  radioKeyboard(event("ArrowRight", choices[2]), false, select);
  assert.deepEqual(calls, ["prevent", "stop", "focus-0", "click-0"]);
});

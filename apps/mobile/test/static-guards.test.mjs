/**
 * Static guards for the mobile source tree.
 *
 * These are not behaviour tests — they are the anti-regression fence for the two
 * failures that shipped this milestone, both of which ordinary unit tests could
 * not have caught:
 *
 *   1. E6-T5: `storage.ts` reached expo-file-system through a dynamic require.
 *      Metro could not resolve it, the throw was caught, and persistence
 *      silently degraded to a backend React Native does not have, so a
 *      force-quit lost the draft queue. A mock-based test would have passed,
 *      because a mock makes "is the module actually wired up" disappear.
 *   2. The same shape in prose: a docstring asserted `never rejects` while
 *      `JSON.stringify` threw synchronously at the call site.
 *
 * What is verifiable statically is verified here; what is not is covered
 * elsewhere — `expo export` is the only thing that proves the real module lands
 * in the Metro graph, and that stays a manual release gate (see
 * docs/HANDOFF-mobile.md).
 *
 * Run with the built-in runner, no test framework and no new dependencies:
 *   node --test test/*.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const testDir = fileURLToPath(new URL(".", import.meta.url));
const mobileRoot = join(testDir, "..");
const srcRoot = join(mobileRoot, "src");

/** Every .ts/.tsx under `src/`, depth-first, in a stable order. */
function listSourceFiles(dir) {
  const found = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    // Missing or unreadable `src/`. Return nothing so `scannerFindsTheSourceTree`
    // reports it as a named failure, instead of the whole file dying with an ENOENT
    // stack trace that names no guard at all.
    return found;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...listSourceFiles(full));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      found.push(full);
    }
  }
  return found.sort();
}

const sourceFiles = listSourceFiles(srcRoot);

/** Human-readable path for failure messages. */
function rel(file) {
  return relative(mobileRoot, file);
}

/** 1-based line number of `index` inside `content`. */
function lineOf(content, index) {
  return content.slice(0, index).split("\n").length;
}

/** The full text of the line containing `index`. */
function lineAt(content, index) {
  const start = content.lastIndexOf("\n", index) + 1;
  const end = content.indexOf("\n", index);
  return content.slice(start, end === -1 ? content.length : end);
}

/**
 * Whether `index` sits inside a comment.
 *
 * This matters only for how a hit is *reported*, never for whether it counts: the
 * guards scan raw text on purpose (see `noRequireCalls`), so a comment can trip
 * them. Without a label, a maintainer reading `storage.ts:8  globalThis.require`
 * goes to line 8, finds prose, and the cheapest way to get CI green is to loosen
 * the guard — the exact outcome the guard exists to prevent. So a comment hit is
 * reported as `[comment]` with the wording that would keep everyone honest.
 */
function isInComment(content, index) {
  const lineStart = content.lastIndexOf("\n", index) + 1;
  const beforeOnLine = content.slice(lineStart, index);
  // A `//` earlier on the same line comments out everything after it.
  if (/\/\//.test(beforeOnLine)) return true;
  // Inside a `/* … */` block that has not been closed yet.
  const upToHere = content.slice(0, index);
  const opens = (upToHere.match(/\/\*/g) ?? []).length;
  const closes = (upToHere.match(/\*\//g) ?? []).length;
  if (opens > closes) return true;
  // Leading `*` is a JSDoc body line, `//` or `/*` starts a comment line.
  return /^\s*(\/\/|\*|\/\*)/.test(lineAt(content, index));
}

/**
 * Every match of `pattern` across the source tree, reported as `file:line`.
 *
 * A guard that matches nothing and a guard that never ran look identical, which
 * is why `scannerFindsTheSourceTree` below asserts the walk itself works before
 * the other guards are trusted.
 *
 * Hits inside comments are prefixed `[comment]` and carry `commentHint`, so the
 * failure text says "this is prose, reword it" instead of looking like offending
 * code. That label is a reporting detail — it does not exempt the hit.
 */
function offenders(pattern, commentHint) {
  const hits = [];
  for (const file of sourceFiles) {
    const content = readFileSync(file, "utf8");
    const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
    for (const match of content.matchAll(global)) {
      hits.push(formatHit({ file, content, index: match.index, matched: match[0], commentHint }));
    }
  }
  return hits;
}

/**
 * One line of failure text for a hit.
 *
 * Split out of `offenders` so it can be asserted against synthetic content: a
 * formatting test that only runs over the real tree would go vacuous the moment the
 * tree is clean, which it currently is.
 */
function formatHit({ file, content, index, matched, commentHint }) {
  const inComment = isInComment(content, index);
  const where = `${rel(file)}:${lineOf(content, index)}`;
  const label = inComment ? "[in a comment] " : "";
  const hint = inComment && commentHint ? `\n    ${commentHint}` : "";
  return `${where}  ${label}${matched.trim()}${hint}`;
}

/**
 * Import specifiers of a file: `from "x"`, `import("x")` and `require("x")`.
 * Bare `import "x"` side-effect imports are included too.
 */
function importSpecifiers(content) {
  const specifiers = [];
  const patterns = [
    /\bfrom\s+["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /^\s*import\s+["']([^"']+)["']/gm,
  ];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      specifiers.push({ specifier: match[1], index: match.index });
    }
  }
  return specifiers;
}

/**
 * Directory names that only ever hold test doubles. A production module must not
 * import from any of them — that is how a fake ends up in the shipped path.
 */
const TEST_DOUBLE_SEGMENTS = new Set([
  "test",
  "tests",
  "__tests__",
  "__mocks__",
  "__fakes__",
  "__fixtures__",
  "__stubs__",
  "fixtures",
  "doubles",
  "fakes",
  "stubs",
]);

/**
 * File-name suffixes that mark a test double (`x.double.ts`, `x.stub.ts`, …).
 *
 * This is deliberately the ONLY name-based signal, and it is a suffix, not a
 * substring. Two rules were considered and rejected:
 *
 *   - "no path containing `mock`" — `src/lib/mockData.ts` is production code (the
 *     mock-mode dataset every screen runs on when `API_BASE` is unset), so that rule
 *     is red on a healthy tree.
 *   - substring `fake|double|stub` — catches `fakeApi`, but also `stubClient`, which
 *     is a perfectly reasonable production name for an offline backend stand-in. A
 *     guard that fires on healthy code gets weakened by whoever hits it, which costs
 *     more than the case it would have caught.
 *
 * So the rule is: test-double directory, or an explicit `.mock`/`.double`/`.fake`/
 * `.stub` suffix. Anything looser is a false-positive generator; anything this
 * source tree could plausibly name a production module stays green.
 */
const TEST_DOUBLE_BASENAME = /\.(mock|mocks|double|doubles|fake|fakes|stub|stubs)$/;

/** Reason a specifier is a test double, or null if it is fine. */
function testDoubleReason(specifier) {
  const withoutExtension = specifier.replace(/\.(ts|tsx|js|mjs|cjs)$/, "");
  const segments = withoutExtension.split("/").filter((segment) => segment !== "" && segment !== ".");
  const offendingSegment = segments.find((segment) => TEST_DOUBLE_SEGMENTS.has(segment));
  if (offendingSegment) {
    return `imports from a test-double directory ("${offendingSegment}/")`;
  }
  const name = basename(withoutExtension);
  if (TEST_DOUBLE_BASENAME.test(name)) {
    return `imports a test double ("${name}")`;
  }
  return null;
}

test("scannerFindsTheSourceTree", () => {
  // Without this, every guard below would pass on an empty file list and look
  // green while checking nothing.
  assert.ok(sourceFiles.length > 0, `no .ts/.tsx files found under ${rel(srcRoot)}`);
  assert.ok(
    sourceFiles.some((file) => rel(file) === join("src", "offline", "storage.ts")),
    "src/offline/storage.ts is not in the scanned set",
  );
});

/**
 * Property access named `require`: `x.require`, `x.require(...)`, `x.require?.(...)`.
 *
 * This is deliberately broader than matching `globalThis.require` adjacently. The
 * code that actually shipped the E6-T5 bug read:
 *
 *   const req = (globalThis as { require?: (id: string) => unknown }).require;
 *
 * A type assertion sits between `globalThis` and `.require`, so an adjacency-only
 * pattern would have found nothing and the guard would have been decorative. The
 * `historicalShapesAreCaught` test below pins that exact string as a fixture.
 *
 * `\b` after `require` keeps `obj.requireConsent` out of the net.
 */
const DYNAMIC_REQUIRE_ACCESS = /\.\s*require\b/;
const DYNAMIC_REQUIRE_GLOBAL = /globalThis\s*\[\s*["']require["']\s*\]/;

/**
 * Shown next to a `[comment]` hit so the fix is "reword the prose", not "widen the
 * guard". This sentence is itself written to avoid the banned adjacency.
 */
const DYNAMIC_REQUIRE_COMMENT_HINT =
  'comment mentions the banned pattern; write it as "a dynamic require reached through globalThis"';

/** Discovered violations of the "dynamic require" guard, across the tree. */
function dynamicRequireHits() {
  return [
    ...offenders(DYNAMIC_REQUIRE_ACCESS, DYNAMIC_REQUIRE_COMMENT_HINT),
    ...offenders(DYNAMIC_REQUIRE_GLOBAL, DYNAMIC_REQUIRE_COMMENT_HINT),
  ];
}

test("noDynamicRequireThroughGlobalThis", () => {
  // The E6-T5 regression: a require reached through `globalThis` is invisible to
  // Metro, throws at runtime, and the catch that follows turns a hard failure
  // into silent degradation. The original shape is pinned in
  // `historicalShapesAreCaught` below, so this guard cannot quietly narrow.
  const hits = dynamicRequireHits();
  assert.deepEqual(hits, [], `dynamic require in app source:\n${hits.join("\n")}`);
});

test("historicalShapesAreCaught", () => {
  // A guard that has never failed is indistinguishable from one that cannot fail.
  // These fixtures are the exact shapes that shipped real defects, asserted
  // against the guard patterns themselves — narrow a pattern and this goes red.
  assert.ok(
    DYNAMIC_REQUIRE_ACCESS.test("const req = (globalThis as { require?: (id: string) => unknown }).require;"),
    "the guard no longer catches the E6-T5 shape (cast between globalThis and .require)",
  );
  assert.ok(
    DYNAMIC_REQUIRE_ACCESS.test('const mod = require_this.require("expo-file-system");'),
    "the guard no longer catches a plain .require() call",
  );
  assert.ok(
    DYNAMIC_REQUIRE_GLOBAL.test('const req = globalThis["require"];'),
    "the guard no longer catches bracket access to require",
  );
  assert.ok(
    !DYNAMIC_REQUIRE_ACCESS.test("const ok = flags.requireConsent;"),
    "the guard over-matches: .requireConsent is a normal property",
  );
});

test("deliberateExemptions", () => {
  // `src/lib/mockData.ts` is production code (the mock-mode dataset every screen
  // runs on when API_BASE is unset). A "no path containing mock" rule would fail
  // on a healthy tree, so the exemption is asserted rather than assumed.
  assert.equal(testDoubleReason("../lib/mockData"), null, "src/lib/mockData.ts is production code");
  assert.equal(testDoubleReason("../../lib/mockData"), null, "src/lib/mockData.ts is production code");
  assert.match(testDoubleReason("../../test/helper") ?? "", /test-double directory/);
  assert.match(testDoubleReason("../__mocks__/api") ?? "", /test-double directory/);
  assert.match(testDoubleReason("../__fakes__/api") ?? "", /test-double directory/);
  assert.match(testDoubleReason("./draft.double") ?? "", /test double/);
  assert.match(testDoubleReason("./api.stub") ?? "", /test double/);
  // Substring matching for fake/double/stub was removed on review. `stubClient` is a
  // plausible production name for an offline backend stand-in, and a guard that fires
  // on healthy code gets weakened by whoever trips it. Pinned here so the decision is
  // visible rather than looking like an oversight.
  assert.equal(testDoubleReason("./fakeApi"), null, "substring matching is deliberately not used");
  assert.equal(testDoubleReason("./stubClient"), null, "substring matching is deliberately not used");
  assert.equal(testDoubleReason("./mockApi"), null, "substring matching is deliberately not used");

  // The natural-language traps QA found in the real tree: none of the guards may
  // treat these as a hit. `mock://` is a URL scheme, `MOCK_*` a constant, and the
  // comments talk about mock mode.
  for (const benign of ["mock://onmodel/item-1/model", "MOCK_FREE_TIER_ITEM_LIMIT", "mock mode", "mockData"]) {
    assert.ok(!DYNAMIC_REQUIRE_ACCESS.test(benign));
    assert.ok(!DYNAMIC_REQUIRE_GLOBAL.test(benign));
    assert.ok(!/(?:^|[^\w.$])require\s*\(/m.test(benign));
    assert.ok(!/\bjest\s*\.\s*mock\s*\(/.test(benign));
  }
});

test("noFrameworkMockCalls", () => {
  // There is no test framework in this app (the runner is `node --test`), so a
  // `jest.mock`/`vi.mock` in `src/` can only be a leftover — and auto-hoisted mocks
  // are exactly what would make a wiring problem invisible to a test.
  const hits = [
    ...offenders(/\bjest\s*\.\s*mock\s*\(/m),
    ...offenders(/\bvi\s*\.\s*mock\s*\(/m),
  ];
  assert.deepEqual(hits, [], `framework mocking in app source:\n${hits.join("\n")}`);
});

test("noRequireCalls", () => {
  // Any CommonJS require in the app source is a resolution risk Metro cannot
  // police at build time. There are zero today; keep it that way.
  //
  // Raw-text scan, so comments and string literals can trip it. That is a decision,
  // not an oversight: telling comments apart from code needs a parser, and the
  // failure mode of a parser we get subtly wrong is a *missed* violation. Prose that
  // spells out the banned pattern also teaches it to the next reader — storage.ts's
  // own header was reworded for exactly that reason. The cost is that a comment hit
  // is reported as such (with a reword hint) instead of being silently exempted; a
  // string literal hit has to be reworded too, which no message in this app needs to
  // do today.
  const hits = offenders(
    /(?:^|[^\w.$])require\s*\(/m,
    'comment or string mentions the banned call; reword it rather than widening the guard',
  );
  assert.deepEqual(hits, [], `require() calls in app source:\n${hits.join("\n")}`);
});

test("commentHitsAreLabelledNotSilentlyExempt", () => {
  // The point of the label: someone who rewrites storage.ts's header to the accurate
  // `globalThis.require` must see "this is prose, reword it" — not a hit that reads
  // like offending code at line 8, whose cheapest fix is to loosen the guard.
  const comment = " * The old code reached through globalThis.require and Metro failed.\n";
  const commentIndex = comment.indexOf("globalThis");
  assert.equal(isInComment(comment, commentIndex), true, "a JSDoc line is a comment");

  const inline = "const x = 1; // never globalThis.require here\n";
  assert.equal(isInComment(inline, inline.indexOf("globalThis")), true, "// starts a comment mid-line");

  const block = "/*\n * globalThis.require\n */\n";
  assert.equal(isInComment(block, block.indexOf("globalThis")), true, "inside a block comment");

  const code = "const req = (globalThis as { require?: unknown }).require;\n";
  assert.equal(isInComment(code, code.indexOf("globalThis")), false, "real code is not a comment");

  // The formatted message is what a maintainer actually reads, so assert on it
  // directly rather than hoping the tree contains a comment hit today.
  const commentHit = formatHit({
    file: join(srcRoot, "offline", "storage.ts"),
    content: comment,
    index: commentIndex,
    matched: ".require",
    commentHint: DYNAMIC_REQUIRE_COMMENT_HINT,
  });
  assert.match(commentHit, /storage\.ts:1 {2}\[in a comment\] \.require/);
  assert.match(commentHit, /write it as/);

  const codeHit = formatHit({
    file: join(srcRoot, "offline", "storage.ts"),
    content: code,
    index: code.indexOf(".require"),
    matched: ".require",
    commentHint: DYNAMIC_REQUIRE_COMMENT_HINT,
  });
  assert.ok(!codeHit.includes("[in a comment]"), "code hits must not be labelled as comments");
  assert.ok(!codeHit.includes("write it as"), "code hits get no reword hint");
});

test("noImportsFromTestDoubles", () => {
  const hits = [];
  for (const file of sourceFiles) {
    const content = readFileSync(file, "utf8");
    for (const { specifier, index } of importSpecifiers(content)) {
      const reason = testDoubleReason(specifier);
      if (reason) {
        hits.push(`${rel(file)}:${lineOf(content, index)}  ${reason}: "${specifier}"`);
      }
    }
  }
  assert.deepEqual(hits, [], `production source importing a test double:\n${hits.join("\n")}`);
});

/** A static ESM import of expo-file-system, which is what Metro can follow. */
const STATIC_EXPO_FILE_SYSTEM_IMPORT = /\bfrom\s+["']expo-file-system["']/;

/** A static ESM import of AsyncStorage, which is what makes the adapter real on native. */
const STATIC_ASYNC_STORAGE_IMPORT =
  /\bfrom\s+["']@react-native-async-storage\/async-storage["']/;

/** `createClient(...)` must be handed the adapter, or `persistSession` is a no-op on native. */
const SUPABASE_STORAGE_OPTION = /\bstorage\s*:\s*supabaseSessionStorage\b/;

test("sessionStorageImportsAsyncStorageStatically", () => {
  // E6-T1's fix rests on the same property E6-T5's did: a static import Metro can follow. A
  // runtime lookup would throw, the catch in `createSupabaseClient` would swallow it, and the
  // app would fall back to a fresh anonymous subject every launch — the original bug, hidden.
  assert.ok(
    STATIC_ASYNC_STORAGE_IMPORT.test(
      'import AsyncStorage from "@react-native-async-storage/async-storage";',
    ),
  );
  assert.ok(!STATIC_ASYNC_STORAGE_IMPORT.test('const moduleName = "async-storage";'));

  const sessionPath = join(srcRoot, "auth", "sessionStorage.ts");
  const content = readFileSync(sessionPath, "utf8");
  assert.match(
    content,
    STATIC_ASYNC_STORAGE_IMPORT,
    `${rel(sessionPath)} must import AsyncStorage statically`,
  );
});

test("supabaseClientReceivesTheStorageAdapter", () => {
  // Fixtures first: the pattern must discriminate before it is trusted on the real file.
  assert.ok(SUPABASE_STORAGE_OPTION.test("auth: { persistSession: true, storage: supabaseSessionStorage },"));
  assert.ok(!SUPABASE_STORAGE_OPTION.test("auth: { persistSession: true },"));

  const authPath = join(srcRoot, "auth", "AuthProvider.tsx");
  const content = readFileSync(authPath, "utf8");
  assert.match(
    content,
    SUPABASE_STORAGE_OPTION,
    `${rel(authPath)} must pass \`storage: supabaseSessionStorage\` to createClient, or ` +
      "persistSession silently falls back to memory on native and the anonymous subject is " +
      "re-created on every launch",
  );
});

test("storageImportsExpoFileSystemStatically", () => {
  // The fix for E6-T5, pinned at the source level. This does NOT prove the module
  // reaches the Metro graph (only `expo export` can), but it does fail the moment
  // someone turns the static import back into a runtime lookup.
  //
  // Fixtures first: a pattern that matches everything would pass on any file, so
  // assert it discriminates before trusting the assertion below.
  assert.ok(STATIC_EXPO_FILE_SYSTEM_IMPORT.test('import * as FileSystem from "expo-file-system";'));
  assert.ok(!STATIC_EXPO_FILE_SYSTEM_IMPORT.test('const moduleName = "expo-file-system";'));

  const storagePath = join(srcRoot, "offline", "storage.ts");
  const content = readFileSync(storagePath, "utf8");
  assert.match(
    content,
    STATIC_EXPO_FILE_SYSTEM_IMPORT,
    `${rel(storagePath)} must import expo-file-system statically`,
  );
});

/** Native loader must stay statically reachable. A type import is not a runtime import. */
const STATIC_EXPO_CAMERA_IMPORT = /\bimport\s+(?!type\b)\{[^}]*CameraView[^}]*\}\s+from\s+["']expo-camera["']/;

test("native capture camera adapter remains in the static Metro graph", () => {
  assert.ok(STATIC_EXPO_CAMERA_IMPORT.test('import { CameraView } from "expo-camera";'));
  assert.ok(!STATIC_EXPO_CAMERA_IMPORT.test('import type { CameraView } from "expo-camera";'));
  assert.ok(!STATIC_EXPO_CAMERA_IMPORT.test('const name = "expo-camera";'));
  const capture = readFileSync(join(srcRoot, "screens", "Capture.tsx"), "utf8");
  const nativeBoundary = readFileSync(join(srcRoot, "screens", "CaptureCameraBoundary.tsx"), "utf8");
  const liveAdapter = readFileSync(join(srcRoot, "screens", "LiveCameraBoundary.tsx"), "utf8");
  assert.match(capture, /import CaptureCameraBoundary from "\.\/CaptureCameraBoundary"/);
  assert.match(nativeBoundary, /export \{ default \} from "\.\/LiveCameraBoundary"/);
  assert.match(liveAdapter, STATIC_EXPO_CAMERA_IMPORT);
  assert.match(liveAdapter, /useCameraPermissions\s*\(/);
  assert.match(capture, /takePictureAsync\s*\(/, "the shutter must call takePictureAsync");
  assert.match(capture, /enableTorch=/, "the torch must use the real camera prop");
});

test("explicit web mock path cannot statically evaluate the SDK camera worker", () => {
  const webBoundary = readFileSync(join(srcRoot, "screens", "CaptureCameraBoundary.web.tsx"), "utf8");
  assert.doesNotMatch(webBoundary, STATIC_EXPO_CAMERA_IMPORT);
  assert.doesNotMatch(webBoundary, /from ["']\.\/LiveCameraBoundary["']/);
  assert.match(webBoundary, /lazy\(\(\) => import\("\.\/LiveCameraBoundary"\)\)/);
  assert.match(webBoundary, /if \(!hasApi\) \{[\s\S]*?demoCamera[\s\S]*?\}\s*return <Suspense/);
  assert.match(webBoundary, /if \(!hasApi\) \{[\s\S]*?return <>\{props\.children\(demoCamera\)\}<\/>;/);
  assert.match(webBoundary, /Camera: null,/);
  assert.match(webBoundary, /forcedDemo: true,/);
});

test("theCameraPermissionPluginIsConfigured", () => {
  // `expo-camera` ships a config plugin that is NOT auto-applied. Without it an Android build
  // never declares android.permission.CAMERA and the iOS Info.plist is left to whatever the
  // static block happens to say. This guard pins the wiring; `npx expo config --type public`
  // is the runtime proof (see HANDOFF-mobile.md).
  const appJson = JSON.parse(readFileSync(join(mobileRoot, "app.json"), "utf8"));
  const plugins = appJson.expo?.plugins;
  assert.ok(Array.isArray(plugins), "app.json expo.plugins must be an array");

  const camera = plugins.find(
    (entry) => entry === "expo-camera" || (Array.isArray(entry) && entry[0] === "expo-camera"),
  );
  assert.ok(camera, 'app.json must list the "expo-camera" config plugin');

  const options = Array.isArray(camera) ? camera[1] : {};
  assert.equal(
    options.recordAudioAndroid,
    false,
    "a photo app must not request android.permission.RECORD_AUDIO (recordAudioAndroid defaults to true)",
  );
  assert.equal(
    options.microphonePermission,
    false,
    "no microphone usage string should be added for still photos",
  );
  assert.match(
    options.cameraPermission,
    /camera/i,
    "the iOS camera usage string must explain the camera",
  );
  // Keep the static Info.plist string consistent with the plugin's.
  assert.equal(appJson.expo.ios?.infoPlist?.NSCameraUsageDescription, options.cameraPermission);
  // The photo-library string predates this ticket and must survive it.
  assert.match(
    appJson.expo.ios?.infoPlist?.NSPhotoLibraryUsageDescription ?? "",
    /photo library/i,
  );
});

test("liveModeNoLongerSendsTheRetiredFixture", () => {
  // E6-T2 removed `src/lib/fixture*.ts`. Their reappearance — or a reference to the fixture
  // constants — would mean live mode is describing bytes nobody photographed again.
  assert.equal(
    sourceFiles.filter((file) => /fixture/i.test(basename(file))).length,
    0,
    "src/ must not contain a fixture module",
  );
  const hits = offenders(/FIXTURE_(JPEG_)?(BASE64|SHA256|BYTE_SIZE|CONTENT_TYPE|FILENAME)/);
  assert.deepEqual(hits, [], `retired fixture constants referenced:\n${hits.join("\n")}`);
});

test("aFailedBatchRowNamesWhichItemFailed", () => {
  // E6-T6 DoD: "a per-item failure ... is visible per row (which item, which reason_code ->
  // §6 copy, retry offered)". In a five-shot batch, five identical failure boxes with no
  // `#N` are indistinguishable — the seller cannot tell which shot the Retry button retries.
  // The other three row branches already render `{label}`; the failed branch is the one where
  // identity matters most, so it is the one this guard pins.
  const capture = readFileSync(join(srcRoot, "screens", "Capture.tsx"), "utf8");

  const start = capture.indexOf('if (item.status === "failed"');
  assert.ok(start !== -1, "Capture.tsx must have a failed-row branch");
  // Bound the slice to this branch so a `{label}` in another row cannot satisfy it. The
  // boundary must be the NEXT branch's `if (` — `item.blocked_by_quota` also appears inside
  // this branch's own condition (`!item.blocked_by_quota`), so matching that string alone
  // would truncate the slice before the label.
  const rest = capture.slice(start + 1);
  const nextBranch = rest.indexOf("if (item.blocked_by_quota)");
  const body = nextBranch === -1 ? capture.slice(start) : rest.slice(0, nextBranch);
  assert.match(
    body,
    /failLabel[\s\S]*\{label\}/,
    "the failed-row branch must render the batch `label` (`#N`) so the seller knows which item failed",
  );
});

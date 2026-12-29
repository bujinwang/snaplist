/**
 * E6-T2 — the real capture's byte pipeline and its honest fallback.
 *
 * Before this ticket live mode uploaded a committed 8x8 JPEG fixture, so a real worker
 * rejected every capture as `no_garment`. The two things that make the replacement trustworthy
 * are both testable without a device:
 *
 *   1. the descriptor sent to `POST /v1/items` describes the bytes that will actually be PUT
 *      (`byte_size`, `source_sha256`, `content_type`) — so `sha256Hex` / `base64ToBytes` are
 *      pinned against `node:crypto` and the real fixture JPEG, and `prepareCapturedPhoto` is
 *      run against a controllable `expo-file-system` double;
 *   2. every reason a camera can be unusable decides the same thing: fall back to the mock
 *      path and say so. That decision is a pure function and its whole matrix is asserted here.
 *
 * The modules under test are compiled with the repo's own `typescript` (same approach as
 * `storage-contract.test.mjs` / `live-reconcile.test.mjs`) and required directly. The
 * `expo-file-system` double is written into a scratch `node_modules`, so the import in
 * `capturePhoto.ts` resolves the way the app resolves it — no injection into the shipped path.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url);
const scratch = mkdtempSync(join(tmpdir(), "snaplist-capture-photo-"));

execFileSync(
  process.execPath,
  [
    nodeRequire.resolve("typescript/bin/tsc"),
    join("src", "lib", "photoBytes.ts"),
    join("src", "lib", "capturePhoto.ts"),
    join("src", "lib", "captureFallback.ts"),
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
 * `expo-file-system` 17 double (legacy promise API): only what `capturePhoto.ts` calls.
 *
 * `files` maps a URI to a base64 string, which is what the real legacy API hands back from a
 * base64 read. `copyFails` / `readFails` model the two failures that matter: a full disk and a
 * photo the camera has already released.
 */
const DOUBLE_SOURCE = `// Written by apps/mobile/test/capture-photo.test.mjs into a scratch node_modules.
const state = {
  documentDirectory: "file:///documents/",
  files: new Map(),
  calls: [],
  copyFails: false,
  readFails: false,
  readReturnsEmpty: false,
  deleteFails: false,
};

async function getInfoAsync(uri) {
  state.calls.push(["getInfoAsync", uri]);
  return { exists: state.files.has(uri), uri, isDirectory: uri.endsWith("/") };
}

async function readAsStringAsync(uri, options) {
  state.calls.push(["readAsStringAsync", uri, options && options.encoding]);
  if (state.readFails) throw new Error("readAsStringAsync: ENOENT " + uri);
  if (!state.files.has(uri)) throw new Error("readAsStringAsync: ENOENT " + uri);
  return state.readReturnsEmpty ? "" : state.files.get(uri);
}

async function copyAsync({ from, to }) {
  state.calls.push(["copyAsync", from, to]);
  if (state.copyFails) throw new Error("copyAsync: disk full");
  if (!state.files.has(from)) throw new Error("copyAsync: ENOENT " + from);
  state.files.set(to, state.files.get(from));
}

async function makeDirectoryAsync(uri, options) {
  state.calls.push(["makeDirectoryAsync", uri, options && options.intermediates]);
  state.files.set(uri, "");
}

async function deleteAsync(uri, options) {
  state.calls.push(["deleteAsync", uri, options && options.idempotent]);
  if (state.deleteFails) throw new Error("deleteAsync: EACCES " + uri);
  // idempotent:true means "missing is success"; a missing file otherwise throws, like the real API.
  if (!state.files.has(uri) && !(options && options.idempotent)) {
    throw new Error("deleteAsync: ENOENT " + uri);
  }
  state.files.delete(uri);
}

module.exports = {
  getInfoAsync,
  readAsStringAsync,
  copyAsync,
  makeDirectoryAsync,
  deleteAsync,
  EncodingType: { UTF8: "utf8", Base64: "base64" },
  get documentDirectory() {
    return state.documentDirectory;
  },
  __state: state,
};
`;

const doubleDir = join(scratch, "node_modules", "expo-file-system");
mkdirSync(doubleDir, { recursive: true });
writeFileSync(
  join(doubleDir, "package.json"),
  `${JSON.stringify({ name: "expo-file-system", version: "17.0.1", main: "index.js" }, null, 2)}\n`,
);
writeFileSync(join(doubleDir, "index.js"), DOUBLE_SOURCE);

const fileSystem = nodeRequire(join(doubleDir, "index.js"));
const state = fileSystem.__state;

const photoBytes = nodeRequire(join(scratch, "lib", "photoBytes.js"));
const capturePhoto = nodeRequire(join(scratch, "lib", "capturePhoto.js"));
const captureFallback = nodeRequire(join(scratch, "lib", "captureFallback.js"));

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** The retired 8x8 fixture's base64 — the exact bytes live mode used to upload. */
const FIXTURE_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCzAJ5T/9k=";

const fixtureBytes = Buffer.from(FIXTURE_JPEG_BASE64, "base64");
const FIXTURE_SHA256 = createHash("sha256").update(fixtureBytes).digest("hex");

function resetDouble() {
  state.files.clear();
  state.calls.length = 0;
  state.copyFails = false;
  state.readFails = false;
  state.readReturnsEmpty = false;
  state.deleteFails = false;
  state.documentDirectory = "file:///documents/";
}

// ---------------------------------------------------------------------------------------------
// SHA-256 + base64 (the descriptor's arithmetic)
// ---------------------------------------------------------------------------------------------

test("sha256Hex matches node:crypto for the empty input, the fixture, and boundary lengths", () => {
  const cases = [
    Buffer.alloc(0),
    fixtureBytes,
    Buffer.from("abc"),
    Buffer.alloc(55, 7),
    Buffer.alloc(56, 7), // first length that needs an extra padding block
    Buffer.alloc(64, 7),
    Buffer.alloc(1000, 7),
  ];
  for (const bytes of cases) {
    const expected = createHash("sha256").update(bytes).digest("hex");
    assert.equal(
      photoBytes.sha256Hex(new Uint8Array(bytes)),
      expected,
      `sha256 mismatch at ${bytes.length} bytes`,
    );
  }
});

test("sha256Hex produces the API's 64 lowercase hex characters", () => {
  const digest = photoBytes.sha256Hex(fixtureBytes);
  assert.match(digest, /^[0-9a-f]{64}$/);
});

test("the retired fixture's digest is reproducible — the old constants were honest", () => {
  // Guards the premise of the ticket: the constants were correct for the fixture, which is why
  // nothing failed until a real worker read the bytes. The new path computes this value, it
  // does not hardcode it.
  assert.equal(
    FIXTURE_SHA256,
    "c39d3e823b0e9af12653da88d5021c6cf0f908ee0ec25d492354ede59a3c8a39",
  );
  assert.equal(fixtureBytes.length, 287);
});

test("base64ToBytes round-trips and accepts data URIs and missing padding", () => {
  const bytes = photoBytes.base64ToBytes(FIXTURE_JPEG_BASE64);
  assert.deepEqual(Buffer.from(bytes), fixtureBytes);

  const asDataUri = `data:image/jpeg;base64,${FIXTURE_JPEG_BASE64}`;
  assert.deepEqual(Buffer.from(photoBytes.base64ToBytes(asDataUri)), fixtureBytes);

  // Every unpadded length class decodes identically to the padded form.
  for (const raw of ["YQ==", "YWI=", "YWJj", "YWJjZA=="]) {
    const padded = Buffer.from(raw, "base64");
    const unpadded = raw.replace(/=+$/, "");
    assert.deepEqual(Buffer.from(photoBytes.base64ToBytes(unpadded)), padded);
  }
});

test("base64ToBytes refuses an invalid character instead of silently truncating", () => {
  // A truncated decode would produce a digest for bytes that are not the photo; the API would
  // accept the create and the worker would read something nobody described.
  assert.throws(() => photoBytes.base64ToBytes("YWJj!!"), /Invalid base64 character/);
  assert.throws(() => photoBytes.stripDataUri("data:image/jpeg;base64"), /Malformed data URI/);
});

// ---------------------------------------------------------------------------------------------
// Content type / filename
// ---------------------------------------------------------------------------------------------

test("content_type comes from the URI, and an unknown extension is JPEG", () => {
  assert.equal(capturePhoto.contentTypeForUri("file:///tmp/Camera/abc.jpg"), "image/jpeg");
  assert.equal(capturePhoto.contentTypeForUri("file:///tmp/Camera/abc.JPEG"), "image/jpeg");
  assert.equal(capturePhoto.contentTypeForUri("file:///tmp/abc.png"), "image/png");
  assert.equal(capturePhoto.contentTypeForUri("file:///tmp/abc.webp"), "image/webp");
  assert.equal(capturePhoto.contentTypeForUri("file:///tmp/abc.heic"), "image/heic");
  assert.equal(capturePhoto.contentTypeForUri("file:///tmp/abc"), "image/jpeg");
  // The web path returns a data URI whose header declares its own type.
  assert.equal(capturePhoto.contentTypeForUri("data:image/png;base64,AAAA"), "image/png");
  assert.equal(capturePhoto.contentTypeForUri("data:image/jpeg;base64,AAAA"), "image/jpeg");
  // A data URI type the signed upload does not accept degrades to JPEG, never to an
  // unsupported type the API would 415.
  assert.equal(capturePhoto.contentTypeForUri("data:image/gif;base64,AAAA"), "image/jpeg");
});

test("every content type this module can emit is one the API accepts", () => {
  for (const uri of ["a.jpg", "a.png", "a.webp", "a.heic", "data:image/gif;base64,AA"]) {
    const contentType = capturePhoto.contentTypeForUri(uri);
    assert.ok(
      capturePhoto.ACCEPTED_PHOTO_CONTENT_TYPES.includes(contentType),
      `${uri} produced ${contentType}, which the upload route would reject`,
    );
  }
  assert.equal(capturePhoto.filenameForContentType("image/png"), "capture.png");
  assert.equal(capturePhoto.filenameForContentType("image/heic"), "capture.heic");
});

// ---------------------------------------------------------------------------------------------
// Staging + describing a native file
// ---------------------------------------------------------------------------------------------

test("prepareCapturedPhoto copies the camera file into documentDirectory and describes it", async () => {
  resetDouble();
  const cameraUri = "file:///cache/Camera/abc.jpg";
  state.files.set(cameraUri, FIXTURE_JPEG_BASE64);

  const descriptor = await capturePhoto.prepareCapturedPhoto(cameraUri, "item-1");

  const staged = "file:///documents/captures/item-1.jpg";
  assert.equal(descriptor.uri, staged, "the upload must target the durable copy");
  assert.equal(state.files.get(staged), FIXTURE_JPEG_BASE64, "the bytes were copied");
  assert.equal(descriptor.content_type, "image/jpeg");
  assert.equal(descriptor.byte_size, fixtureBytes.length);
  assert.equal(descriptor.source_sha256, FIXTURE_SHA256);
  assert.equal(descriptor.filename, "capture.jpg");

  const calls = state.calls.map((c) => c[0]);
  assert.ok(calls.includes("makeDirectoryAsync"), "the captures/ directory is created");
  assert.ok(calls.includes("copyAsync"));
});

test("a retry reuses the durable copy instead of copying again", async () => {
  resetDouble();
  const cameraUri = "file:///cache/Camera/abc.jpg";
  state.files.set(cameraUri, FIXTURE_JPEG_BASE64);
  state.files.set("file:///documents/captures/item-1.jpg", FIXTURE_JPEG_BASE64);

  const descriptor = await capturePhoto.prepareCapturedPhoto(cameraUri, "item-1");
  assert.equal(descriptor.uri, "file:///documents/captures/item-1.jpg");
  assert.ok(
    !state.calls.some((c) => c[0] === "copyAsync"),
    "an existing staged copy must not be re-copied (a half-write would corrupt the photo)",
  );
});

test("a URI already inside documentDirectory is not copied onto itself", async () => {
  resetDouble();
  const staged = "file:///documents/captures/item-1.jpg";
  state.files.set(staged, FIXTURE_JPEG_BASE64);

  const descriptor = await capturePhoto.prepareCapturedPhoto(staged, "item-1");
  assert.equal(descriptor.uri, staged);
  assert.ok(!state.calls.some((c) => c[0] === "copyAsync"));
  assert.equal(descriptor.source_sha256, FIXTURE_SHA256);
});

test("a zero-byte capture fails loudly rather than describing nothing", async () => {
  resetDouble();
  state.files.set("file:///cache/Camera/abc.jpg", FIXTURE_JPEG_BASE64);
  state.readReturnsEmpty = true;

  await assert.rejects(
    () => capturePhoto.prepareCapturedPhoto("file:///cache/Camera/abc.jpg", "item-1"),
    /empty/,
  );
});

test("a copy failure propagates — no draft may be committed over a lost photo", async () => {
  resetDouble();
  state.files.set("file:///cache/Camera/abc.jpg", FIXTURE_JPEG_BASE64);
  state.copyFails = true;

  await assert.rejects(
    () => capturePhoto.prepareCapturedPhoto("file:///cache/Camera/abc.jpg", "item-1"),
    /disk full/,
  );
});

test("with no documentDirectory the capture is still described, never discarded", async () => {
  resetDouble();
  state.documentDirectory = null;
  const cameraUri = "file:///cache/Camera/abc.jpg";
  state.files.set(cameraUri, FIXTURE_JPEG_BASE64);

  const descriptor = await capturePhoto.prepareCapturedPhoto(cameraUri, "item-1");
  assert.equal(descriptor.uri, cameraUri, "the source is used as-is for this session");
  assert.equal(descriptor.source_sha256, FIXTURE_SHA256);
});

// ---------------------------------------------------------------------------------------------
// The web path (a data: URI, no file system)
// ---------------------------------------------------------------------------------------------

test("a web data URI is described from its own bytes and never touches the file system", async () => {
  resetDouble();
  const dataUri = `data:image/jpeg;base64,${FIXTURE_JPEG_BASE64}`;

  const descriptor = await capturePhoto.prepareCapturedPhoto(dataUri, "item-web");
  assert.equal(descriptor.uri, dataUri);
  assert.equal(descriptor.byte_size, fixtureBytes.length);
  assert.equal(descriptor.source_sha256, FIXTURE_SHA256);
  assert.equal(descriptor.content_type, "image/jpeg");
  assert.deepEqual(state.calls, [], "web has no file system to call");
});

test("two different photos produce two different digests (the descriptor is not a constant)", async () => {
  resetDouble();
  const a = Buffer.from("photo-a-bytes");
  const b = Buffer.from("photo-b-bytes");
  state.files.set("file:///cache/a.jpg", a.toString("base64"));
  state.files.set("file:///cache/b.jpg", b.toString("base64"));

  const first = await capturePhoto.prepareCapturedPhoto("file:///cache/a.jpg", "a");
  const second = await capturePhoto.prepareCapturedPhoto("file:///cache/b.jpg", "b");
  assert.notEqual(first.source_sha256, second.source_sha256);
  assert.equal(first.byte_size, a.length);
  assert.equal(second.byte_size, b.length);
  assert.equal(first.source_sha256, createHash("sha256").update(a).digest("hex"));
  assert.equal(second.source_sha256, createHash("sha256").update(b).digest("hex"));
});

// ---------------------------------------------------------------------------------------------
// The fallback decision
// ---------------------------------------------------------------------------------------------

const { decideCaptureSource, resolveCameraAvailability, FALLBACK_NOTE } = captureFallback;

test("native does not trust the isAvailableAsync probe, because the module lacks it", () => {
  // expo-camera@15's iOS/Android modules expose no `isAvailableAsync` (verified against
  // node_modules/expo-camera/ios/CameraViewModule.swift and .../android/.../CameraViewModule.kt,
  // and pinned by `expoCameraNativeHasNoIsAvailableAsync` below). The call therefore REJECTS on
  // every real phone; treating that as "no camera" would send every device to the mock path.
  for (const platform of ["ios", "android"]) {
    assert.equal(resolveCameraAvailability(platform, null), true, `${platform}: probe threw`);
    assert.equal(resolveCameraAvailability(platform, false), true, `${platform}: probe false`);
    assert.equal(resolveCameraAvailability(platform, true), true);
  }
});

test("web trusts the probe: no mediaDevices or a throw means no camera", () => {
  assert.equal(resolveCameraAvailability("web", true), true);
  assert.equal(resolveCameraAvailability("web", false), false);
  assert.equal(resolveCameraAvailability("web", null), false);
});

test("expoCameraNativeHasNoIsAvailableAsync (the reason the probe is web-only)", () => {
  // Reads the installed package, so an upgrade that DOES add the native function makes this
  // test fail — and that is the prompt to revisit `resolveCameraAvailability`, not a nuisance.
  const pkgRoot = join(mobileRoot, "node_modules", "expo-camera");
  const ios = readFileSync(join(pkgRoot, "ios", "CameraViewModule.swift"), "utf8");
  assert.doesNotMatch(
    ios,
    /isAvailableAsync/,
    "expo-camera's iOS module now implements isAvailableAsync — revisit the web-only rule",
  );
  const androidDir = join(pkgRoot, "android", "src", "main", "java", "expo", "modules", "camera");
  const kt = readFileSync(join(androidDir, "CameraViewModule.kt"), "utf8");
  assert.doesNotMatch(
    kt,
    /isAvailableAsync/,
    "expo-camera's Android module now implements isAvailableAsync — revisit the web-only rule",
  );
});

test("a granted camera on an available device uses the camera", () => {
  const decision = decideCaptureSource({
    cameraAvailable: true,
    permission: { granted: true, canAskAgain: true },
    mountError: null,
  });
  assert.deepEqual(decision, { kind: "camera" });
});

test("permission denied with another prompt possible falls back and says so", () => {
  const decision = decideCaptureSource({
    cameraAvailable: true,
    permission: { granted: false, canAskAgain: true },
    mountError: null,
  });
  assert.equal(decision.kind, "mock");
  assert.equal(decision.reason, "permission_denied");
  assert.equal(decision.note, FALLBACK_NOTE.permission_denied);
  assert.match(decision.note, /demo camera/i);
});

test("permission blocked (canAskAgain false) is a distinct, Settings-shaped fallback", () => {
  const decision = decideCaptureSource({
    cameraAvailable: true,
    permission: { granted: false, canAskAgain: false },
    mountError: null,
  });
  assert.equal(decision.kind, "mock");
  assert.equal(decision.reason, "permission_blocked");
  assert.match(decision.note, /Settings/);
});

test("no camera, or a probe that threw, is unavailable — never a silent success", () => {
  for (const cameraAvailable of [false, null]) {
    const decision = decideCaptureSource({
      cameraAvailable,
      permission: { granted: true, canAskAgain: true },
      mountError: null,
    });
    assert.equal(decision.kind, "mock", `cameraAvailable=${cameraAvailable} must fall back`);
    assert.equal(decision.reason, "camera_unavailable");
  }
});

test("a mount error wins over a granted permission (the preview died)", () => {
  const decision = decideCaptureSource({
    cameraAvailable: true,
    permission: { granted: true, canAskAgain: true },
    mountError: "NotAllowedError: Permission denied",
  });
  assert.equal(decision.kind, "mock");
  assert.equal(decision.reason, "camera_error");
  assert.equal(decision.note, FALLBACK_NOTE.camera_error);
});

test("an unanswered permission query is 'still checking', not a fallback", () => {
  // The screen renders a checking state; showing mock copy here would flash a false fallback
  // for a camera that is about to be granted.
  const decision = decideCaptureSource({
    cameraAvailable: true,
    permission: null,
    mountError: null,
  });
  assert.deepEqual(decision, { kind: "camera" });
});

test("every fallback reason has distinct seller copy with no reason code", () => {
  const reasons = ["permission_denied", "permission_blocked", "camera_unavailable", "camera_error"];
  const notes = reasons.map((reason) => FALLBACK_NOTE[reason]);
  assert.equal(new Set(notes).size, reasons.length, "each reason needs its own copy");
  for (const note of notes) {
    assert.ok(note.length > 20, "a note must actually explain the state");
    assert.doesNotMatch(note, /permission_denied|permission_blocked|camera_unavailable|camera_error/);
  }
});

// ---------------------------------------------------------------------------------------------
// removeCapturedPhoto — the draft-removal lifecycle (E6-T5)
//
// A staged original is a multi-megabyte JPEG in the durable directory, so nothing evicts it.
// Without deletion, every Remove leaks a photo forever. The guard matters as much as the
// delete: a draft row must never be able to delete a file the app did not create.
// ---------------------------------------------------------------------------------------------

test("remove_deletes_a_staged_capture", async () => {
  resetDouble();
  const uri = "file:///documents/captures/item-1.jpg";
  state.files.set(uri, FIXTURE_JPEG_BASE64);

  const removed = await capturePhoto.removeCapturedPhoto(uri, capturePhoto.expoPhotoFileSystem);

  assert.equal(removed, true);
  assert.equal(state.files.has(uri), false, "the staged photo must be gone");
  const call = state.calls.find((c) => c[0] === "deleteAsync");
  assert.deepEqual(call, ["deleteAsync", uri, true], "delete must be idempotent");
});

test("remove_is_silent_when_the_file_is_already_gone", async () => {
  resetDouble();
  // No file staged. `idempotent: true` means the real API resolves; the helper returns true.
  const removed = await capturePhoto.removeCapturedPhoto(
    "file:///documents/captures/missing.jpg",
    capturePhoto.expoPhotoFileSystem,
  );
  assert.equal(removed, true);
});

test("remove_never_throws_when_the_delete_fails", async () => {
  resetDouble();
  const uri = "file:///documents/captures/item-2.jpg";
  state.files.set(uri, FIXTURE_JPEG_BASE64);
  state.deleteFails = true;

  // A discard the seller already confirmed must not fail on cleanup.
  const removed = await capturePhoto.removeCapturedPhoto(uri, capturePhoto.expoPhotoFileSystem);
  assert.equal(removed, false, "a failed delete reports false, it does not throw");
});

test("remove_leaves_a_web_data_uri_alone", async () => {
  resetDouble();
  const removed = await capturePhoto.removeCapturedPhoto(
    "data:image/jpeg;base64," + FIXTURE_JPEG_BASE64,
    capturePhoto.expoPhotoFileSystem,
  );
  assert.equal(removed, false);
  assert.equal(state.calls.some((c) => c[0] === "deleteAsync"), false);
});

test("remove_refuses_paths_outside_the_capture_directory", async () => {
  resetDouble();
  // Each of these is a draft that has been corrupted or hand-edited (or a camera cache path).
  // None may cause a delete: a draft row is not a capability to remove arbitrary files.
  const forbidden = [
    "file:///documents/other/item-3.jpg", // sibling directory
    "file:///documents/captures/../secret.jpg", // traversal
    "file:///documents/captures/sub/item-4.jpg", // nested, not a direct child
    "file:///tmp/camera/cache.jpg", // outside documentDirectory
    "file:///documents/captures/", // the folder itself
    "", // empty
  ];
  for (const uri of forbidden) {
    const removed = await capturePhoto.removeCapturedPhoto(uri, capturePhoto.expoPhotoFileSystem);
    assert.equal(removed, false, `must not delete ${JSON.stringify(uri)}`);
  }
  assert.equal(
    state.calls.some((c) => c[0] === "deleteAsync"),
    false,
    "no delete may be attempted for a non-capture path",
  );
});

test("remove_returns_false_when_there_is_no_durable_directory", async () => {
  resetDouble();
  state.documentDirectory = null;
  const removed = await capturePhoto.removeCapturedPhoto(
    "file:///documents/captures/item-5.jpg",
    capturePhoto.expoPhotoFileSystem,
  );
  assert.equal(removed, false);
  assert.equal(state.calls.some((c) => c[0] === "deleteAsync"), false);
});

test("explicit offline web demo overrides even an available granted physical camera", () => {
  for (const input of [
    { cameraAvailable: true, permission: { granted: true, canAskAgain: true }, mountError: null },
    { cameraAvailable: true, permission: null, mountError: null },
    { cameraAvailable: true, permission: { granted: false, canAskAgain: true }, mountError: "Unavailable" },
  ]) {
    const decision = decideCaptureSource({ ...input, forcedDemo: true });
    assert.equal(decision.kind, "mock");
    assert.equal(decision.reason, "offline_demo");
    assert.equal(decision.note, FALLBACK_NOTE.offline_demo);
    assert.match(decision.note, /No camera is accessed, photo taken, or image uploaded/);
  }
});

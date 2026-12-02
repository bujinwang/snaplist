/**
 * `eventItemId` — which id an analytics event carries (`src/lib/liveFlow.ts`).
 *
 * Why this is a test and not a comment: `POST /v1/events` binds `item_id` to the caller. It
 * looks the uuid up with `repository.get_item(..., user_id=caller.user_id)` and answers **404**
 * for anything it cannot resolve (`apps/api/routers/events.py`, rule 3). The local
 * `DraftItem.item_id` is a client-side screen key the server has never seen, so emitting it in
 * live mode 404s the event — and `analytics.ts` drops a failed send with a console warning, so
 * the funnel loses the row with no user-visible error. The reports also join on this id
 * (`activation_items_exported_7d`, `tool_time_ms` per item), so a mixed stream splits one item
 * into two.
 *
 * The rule: the SERVER id whenever one exists, the local id only when the item never reached the
 * server (mock mode, or a capture that failed before create).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const nodeRequire = createRequire(import.meta.url);

const scratch = mkdtempSync(join(tmpdir(), "snaplist-event-item-id-"));

execFileSync(
  process.execPath,
  [
    nodeRequire.resolve("typescript/bin/tsc"),
    join("src", "lib", "liveFlow.ts"),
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
    "--strict",
  ],
  { cwd: mobileRoot, stdio: "pipe" },
);

const flow = nodeRequire(join(scratch, "lib", "liveFlow.js"));
const LOCAL = "11111111-1111-4111-8111-111111111111";
const SERVER = "22222222-2222-4222-8222-222222222222";

after(() => rmSync(scratch, { recursive: true, force: true }));

test("a draft that reached the server emits the SERVER id", () => {
  assert.equal(flow.eventItemId({ item_id: LOCAL, server_item_id: SERVER }), SERVER);
});

test("a mock-mode draft (no server id) emits the LOCAL id", () => {
  assert.equal(flow.eventItemId({ item_id: LOCAL }), LOCAL);
  assert.equal(flow.eventItemId({ item_id: LOCAL, server_item_id: undefined }), LOCAL);
});

test("an empty or whitespace server id falls back to the local id", () => {
  // A draft can carry an empty string through a partial reconcile; it must not emit "" as the
  // join key (the server would reject it as a malformed uuid, not even a 404).
  assert.equal(flow.eventItemId({ item_id: LOCAL, server_item_id: "" }), LOCAL);
  assert.equal(flow.eventItemId({ item_id: LOCAL, server_item_id: "   " }), LOCAL);
});

test("the two ids are never the same value by accident in this fixture", () => {
  // Guards the test itself: if LOCAL === SERVER the first assertion proves nothing.
  assert.notEqual(LOCAL, SERVER);
});

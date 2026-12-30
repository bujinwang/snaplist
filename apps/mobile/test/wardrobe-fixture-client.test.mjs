/** Test exact explicit synthetic local fixture transport with controlled response races. */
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
const scratch = mkdtempSync(join(tmpdir(), "snaplist-wardrobe-fixture-client-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
execFileSync(process.execPath, [
  require.resolve("typescript/bin/tsc"), "test/wardrobe-fixture/client.ts",
  "--rootDir", ".", "--outDir", scratch, "--module", "commonjs", "--target", "es2020",
  "--strict", "--noUncheckedIndexedAccess", "--skipLibCheck", "--moduleResolution", "node",
], { cwd: mobileRoot, stdio: "pipe" });
const { createWardrobeFixtureClient } = require(join(scratch, "test", "wardrobe-fixture", "client.js"));
const ORIGIN = "http://127.0.0.1:43210";
const EPOCH = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ID = "33333333-3333-4333-8333-333333333333";
const ID2 = "44444444-4444-4444-8444-444444444444";
const input = { name: "Synthetic shirt", category: "top", color: "blue", warmth: 1, styles: ["casual"], occasions: ["work"], available: true };
const profile = { preferredColors: ["blue"], preferredStyles: ["casual"], avoidColors: [], budgetCad: 20.5 };
const item = { ...input, id: ID, revision: 1 };
const row = (status, body, epoch=EPOCH) => new Response(JSON.stringify(body), {
  status, headers: { "X-Fixture-View-Epoch": epoch, "Content-Type": "application/json; charset=utf-8" },
});
function harness(responses) {
  let epoch = EPOCH;
  const calls = [];
  const client = createWardrobeFixtureClient({
    origin: ORIGIN, epoch, getCurrentEpoch: () => epoch,
    fetchImpl: async (url, init) => {
      calls.push([url, structuredClone(init)]);
      const r = responses.shift();
      if (typeof r === "function") return r();
      if (r instanceof Error) throw r;
      assert.ok(r, "unexpected request");
      return r;
    },
  });
  return { client, calls, setEpoch(value) { epoch = value; } };
}
const fail = reason => ({ ok: false, reason });

test("strict explicit loopback origin and fresh epoch; no ambient fallback", () => {
  for (const origin of ["https://example.invalid", "http://localhost:42", "http://127.0.0.1:01", ORIGIN+"/", ORIGIN+"/foo", ORIGIN+"?x=1", "http://127.0.0.1:65536"]) {
    assert.throws(() => createWardrobeFixtureClient({ origin, epoch:EPOCH, getCurrentEpoch:()=>EPOCH, fetchImpl:()=>{throw Error("must not call")} }));
  }
});
test("actual client narrow paths and exact revision/payload; no credentials or owner parameters", async () => {
  const changed = {...item, name:"Synthetic renamed", revision:2};
  const h = harness([
    row(200, {wardrobeRevision:0,items:[]}),
    row(201, {wardrobeRevision:1,item}),
    row(200,item),
    row(200,{wardrobeRevision:2,item:changed}),
    row(200,{wardrobeRevision:3,deleted:{id:ID,revision:3}}),
    row(200,{profileRevision:0,profile:null}),
    row(200,{profileRevision:1,profile}),
    row(200,{profileRevision:2,profile:null}),
    row(200,{fixtureOnly:true,wardrobeRevision:3,items:[],tombstones:[{id:ID,revision:3}],profileRevision:2,profile:null}),
  ]);
  const c = h.client;
  assert.deepEqual(await c.listWardrobe(), {ok:true,value:{wardrobeRevision:0,items:[]}});
  assert.ok((await c.createItem(input,0)).ok);
  assert.ok((await c.getItem(ID)).ok);
  assert.ok((await c.updateItem(ID,{...input,name:changed.name},1,1)).ok);
  assert.ok((await c.deleteItem(ID,2,2)).ok);
  assert.ok((await c.getProfile()).ok);
  assert.ok((await c.setProfile(profile,0)).ok);
  assert.ok((await c.clearProfile(1)).ok);
  assert.ok((await c.exportWardrobe()).ok);
  const paths = ["/wardrobe","/wardrobe","/wardrobe/"+ID,"/wardrobe/"+ID,"/wardrobe/"+ID,"/profile","/profile","/profile","/export"];
  assert.deepEqual(h.calls.map(([url])=>url), paths.map(p=>ORIGIN+"/__wardrobe_fixture"+p));
  for (const [,init] of h.calls) {
    assert.equal(init.credentials,"omit");
    assert.equal(init.cache,"no-store");
    assert.equal(init.mode,"same-origin");
    assert.equal(init.redirect,"error");
    assert.equal(init.headers["X-Fixture-View-Epoch"],EPOCH);
    assert.equal(init.headers["X-Fixture-Generation"],undefined);
    assert.equal(init.headers["X-Fixture-Instance"],undefined);
  }
  assert.deepEqual(JSON.parse(h.calls[1][1].body), {item:input,expectedWardrobeRevision:0});
});
test("response epoch is mandatory and old delayed response never delivers data", async () => {
  const wrong = harness([row(200,{wardrobeRevision:0,items:[]},OTHER)]);
  assert.deepEqual(await wrong.client.listWardrobe(), fail("stale"));
  const h = harness([]);
  h.setEpoch(OTHER);
  assert.deepEqual(await h.client.listWardrobe(), fail("stale"));
  assert.equal(h.calls.length,0);
  let finish;
  const delayed = harness([()=>new Promise(resolve=>{finish=resolve})]);
  const pending = delayed.client.listWardrobe();
  await Promise.resolve();
  delayed.setEpoch(OTHER);
  finish(row(200,{wardrobeRevision:1,items:[item]}));
  assert.deepEqual(await pending,fail("stale"));
});
test("malformed or regressive success responses fail closed, identical revision cannot change content", async () => {
  const h = harness([
    row(200,{wardrobeRevision:1,items:[item]}),
    row(200,{wardrobeRevision:0,items:[]}),
    row(200,{wardrobeRevision:1,items:[{...item,name:"Altered without revision"}]}),
    row(200,{wardrobeRevision:1,items:[]}),
    row(200,{wardrobeRevision:2,items:[item,item]}),
    row(200,{wardrobeRevision:2,items:[{...item,ownerId:OTHER}]}),
    row(200,{wardrobeRevision:2,items:[{...item,id:"not UUID"}]}),
    row(200,{wardrobeRevision:2,items:[]}),
    row(200,{wardrobeRevision:3,items:[item]}),
  ]);
  assert.ok((await h.client.listWardrobe()).ok);
  for (let i=0;i<6;i++) assert.deepEqual(await h.client.listWardrobe(),fail("invalid"));
  assert.ok((await h.client.listWardrobe()).ok);
  assert.deepEqual(await h.client.listWardrobe(),fail("invalid")); // Deleted ID cannot resurrect.
});
test("mutation response must prove exact ID, revision and payload; conflict/transport block writes until reload", async () => {
  const h = harness([
    row(201,{wardrobeRevision:2,item}),
    row(200,{wardrobeRevision:1,items:[item]}),
    row(200,{wardrobeRevision:2,item:{...item,id:ID2,revision:2}}),
    row(200,{wardrobeRevision:1,items:[item]}),
    new Error("transport uncertain"),
    row(200,{wardrobeRevision:1,items:[item]}),
    row(409,{error:"revision_conflict"}),
    row(200,{wardrobeRevision:1,items:[item]}),
  ]);
  assert.deepEqual(await h.client.createItem(input,0),fail("reload_required"));
  assert.deepEqual(await h.client.createItem(input,0),fail("reload_required"));
  assert.equal(h.calls.length,1);
  assert.ok((await h.client.listWardrobe()).ok);
  assert.deepEqual(await h.client.updateItem(ID,input,1,1),fail("reload_required"));
  assert.deepEqual(await h.client.deleteItem(ID,1,1),fail("reload_required"));
  assert.ok((await h.client.listWardrobe()).ok);
  assert.deepEqual(await h.client.deleteItem(ID,1,1),fail("reload_required"));
  assert.ok((await h.client.listWardrobe()).ok);
  assert.deepEqual(await h.client.updateItem(ID,input,1,1),fail("conflict"));
  assert.deepEqual(await h.client.updateItem(ID,input,1,1),fail("reload_required"));
  assert.ok((await h.client.listWardrobe()).ok);
  assert.equal(h.calls.length,8);
});
test("strict request shapes, signed IDs and sensitivity fields; profile and wardrobe separate", async () => {
  const h = harness([
    row(409,{error:"revision_conflict"}),
    row(201,{wardrobeRevision:1,item}),
    row(200,{profileRevision:1,profile}),
  ]);
  for (const payload of [{...input,id:ID},{...input,styles:["creator:Example"]},{...input,warmth:1.5}])
    assert.deepEqual(await h.client.createItem(payload,0),fail("invalid"));
  assert.deepEqual(await h.client.getItem("../profile"),fail("invalid"));
  assert.deepEqual(await h.client.setProfile({...profile,traditions:["example"]},0),fail("invalid"));
  assert.deepEqual(await h.client.setProfile(profile,0),fail("conflict"));
  assert.ok((await h.client.createItem(input,0)).ok);
  assert.deepEqual(await h.client.setProfile(profile,0),fail("reload_required"));
  assert.ok((await h.client.getProfile()).ok);
  assert.equal(h.calls.length,3);
});
test("serialized operations snapshot payload once, do not issue queued write after scope change", async () => {
  let finish;
  const h = harness([()=>new Promise(resolve=>{finish=resolve})]);
  const first = h.client.listWardrobe();
  const payload = {...input,styles:[...input.styles]};
  const second = h.client.createItem(payload,0);
  payload.styles.push("new");
  await Promise.resolve();
  h.setEpoch(OTHER);
  finish(row(200,{wardrobeRevision:0,items:[]}));
  assert.deepEqual(await first,fail("stale"));
  assert.deepEqual(await second,fail("stale"));
  assert.equal(h.calls.length,1);
});

test("active view wrong or missing response epoch blocks write until correct scoped reload", async () => {
  for (const wrong of [
    row(201,{wardrobeRevision:1,item},OTHER),
    new Response(JSON.stringify({wardrobeRevision:1,item}), {
      status:201, headers:{"Content-Type":"application/json; charset=utf-8"},
    }),
  ]) {
    const h = harness([
      wrong,
      row(200,{wardrobeRevision:1,items:[item]},OTHER),
      row(200,{wardrobeRevision:1,items:[item]}),
      row(201,{wardrobeRevision:2,item:{...item,id:ID2}}),
    ]);
    assert.deepEqual(await h.client.createItem(input,0),fail("reload_required"));
    assert.deepEqual(await h.client.createItem(input,0),fail("reload_required"));
    assert.equal(h.calls.length,1);
    assert.deepEqual(await h.client.listWardrobe(),fail("stale"));
    assert.deepEqual(await h.client.createItem(input,0),fail("reload_required"));
    assert.equal(h.calls.length,2);
    assert.ok((await h.client.listWardrobe()).ok);
    assert.ok((await h.client.createItem(input,1)).ok);
    assert.equal(h.calls.length,4);
  }
});

test("impossible aggregate-to-item revision expectations or success receipts are refused", async () => {
  const h = harness([
    row(200,{wardrobeRevision:2,item:{...item,revision:3}}),
    row(200,{wardrobeRevision:1,items:[item]}),
    row(200,{wardrobeRevision:2,deleted:{id:ID,revision:3}}),
  ]);
  assert.deepEqual(await h.client.updateItem(ID,input,1,2),fail("invalid"));
  assert.deepEqual(await h.client.deleteItem(ID,1,2),fail("invalid"));
  assert.equal(h.calls.length,0);
  assert.deepEqual(await h.client.updateItem(ID,input,1,1),fail("reload_required"));
  assert.ok((await h.client.listWardrobe()).ok);
  assert.deepEqual(await h.client.deleteItem(ID,1,1),fail("reload_required"));
  assert.equal(h.calls.length,3);
});

test("complete export retains immutable confirmed tombstones and inferred deletion revision floor", async () => {
  const initial = {...item,revision:2};
  const snapshot = (revision,tombstones) => ({fixtureOnly:true,wardrobeRevision:revision,items:[],tombstones,profileRevision:0,profile:null});
  const h = harness([
    row(200,{wardrobeRevision:2,items:[initial]}),
    row(200,{wardrobeRevision:3,deleted:{id:ID,revision:3}}),
    row(200,snapshot(3,[{id:ID2,revision:3}])),
    row(200,snapshot(4,[{id:ID,revision:2},{id:ID2,revision:2}])),
    row(200,snapshot(4,[{id:ID,revision:4}])),
    row(200,snapshot(3,[{id:ID,revision:3}])),
    row(200,snapshot(4,[{id:ID2,revision:4}])),
    row(200,snapshot(3,[{id:ID,revision:3}])),
  ]);
  assert.ok((await h.client.listWardrobe()).ok);
  assert.ok((await h.client.deleteItem(ID,2,2)).ok);
  for (let i=0;i<3;i++) assert.deepEqual(await h.client.exportWardrobe(),fail("invalid"));
  assert.ok((await h.client.exportWardrobe()).ok);
  assert.deepEqual(await h.client.exportWardrobe(),fail("invalid"));
  assert.ok((await h.client.exportWardrobe()).ok);

  const inferred = harness([
    row(200,{wardrobeRevision:2,items:[initial]}),
    row(200,{wardrobeRevision:3,items:[]}),
    row(200,snapshot(3,[])),
    row(200,snapshot(3,[{id:ID,revision:2}])),
    row(200,snapshot(3,[{id:ID,revision:3}])),
    row(200,snapshot(4,[{id:ID,revision:4}])),
  ]);
  assert.ok((await inferred.client.listWardrobe()).ok);
  assert.ok((await inferred.client.listWardrobe()).ok);
  assert.deepEqual(await inferred.client.exportWardrobe(),fail("invalid"));
  assert.deepEqual(await inferred.client.exportWardrobe(),fail("invalid"));
  assert.ok((await inferred.client.exportWardrobe()).ok);
  assert.deepEqual(await inferred.client.exportWardrobe(),fail("invalid"));
});


test("aggregate revisions account for all export rows and known removed IDs", async () => {
  const exportValue = (rev,items,tombstones)=>({fixtureOnly:true,wardrobeRevision:rev,items,tombstones,profileRevision:0,profile:null});
  const h = harness([
    row(200,{wardrobeRevision:1,items:[item,{...item,id:ID2}]}), // sum exceeds owner revision
    row(200,{wardrobeRevision:1,items:[item]}),
    row(200,exportValue(2,[],[{id:ID2,revision:2}])), // valid sum but lost known active ID
    row(200,exportValue(3,[],[{id:ID,revision:2}])), // impossible owner aggregate
    row(200,exportValue(2,[],[{id:ID,revision:2}])),
  ]);
  assert.deepEqual(await h.client.listWardrobe(),fail("invalid"));
  assert.ok((await h.client.listWardrobe()).ok);
  assert.deepEqual(await h.client.exportWardrobe(),fail("invalid"));
  assert.deepEqual(await h.client.exportWardrobe(),fail("invalid"));
  assert.ok((await h.client.exportWardrobe()).ok);
});

test("sample request sends only the preset and revision and checks the exact receipt", async () => {
  const receipt = { wardrobeRevision: 1, item: { ...item, name: "Generated blue tee" } };
  const h = harness([row(201, receipt)]);
  assert.deepEqual(await h.client.createSampleTop(0), { ok: true, value: receipt });
  assert.deepEqual(JSON.parse(h.calls[0][1].body), { sample: "blue-tee", expectedWardrobeRevision: 0 });
  assert.deepEqual(await h.client.createSampleTop(0), fail("conflict"));
  assert.equal(h.calls.length, 1);
  const bad = harness([row(201, { ...receipt, item })]);
  assert.deepEqual(await bad.client.createSampleTop(0), fail("reload_required"));
  assert.deepEqual(await bad.client.createSampleTop(0), fail("reload_required"));
  assert.equal(bad.calls.length, 1);
});

test("private preview rejects unknown items, mismatched receipts and stale views", async () => {
  const list = () => row(200, { wardrobeRevision: 1, items: [item] });
  const preview = { id: ID, revision: 1, png: "https://example.invalid" };
  const h = harness([list(), row(200, preview), row(200, preview, OTHER)]);
  assert.deepEqual(await h.client.previewSample(ID, 1), fail("conflict"));
  assert.equal(h.calls.length, 0);
  await h.client.listWardrobe();
  assert.deepEqual(await h.client.previewSample(ID, 2), fail("conflict"));
  assert.deepEqual(await h.client.previewSample(ID, 1), fail("invalid"));
  assert.deepEqual(await h.client.previewSample(ID, 1), fail("stale"));
  assert.equal(h.calls[1][1].cache, "no-store");
  assert.equal(h.calls[1][1].method, "GET");
  assert.ok(h.calls[1][0].endsWith("/wardrobe/" + ID + "/preview/1"));
});

test("preview requires browser decode and rechecks scope after decoding", async (t) => {
  // A truncated fixture with the expected 64x64 header and IEND but no pixels.
  const png = btoa(atob("iVBORw0KGgoAAAANSUhEUgAAAEAAAABA") + "IEND\xaeB\x60\x82");
  const responses = () => [row(200, { wardrobeRevision: 1, items: [item] }),
    row(200, { id: ID, revision: 1, png })];
  const original = Object.getOwnPropertyDescriptor(globalThis, "Image");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "Image", original);
    else delete globalThis.Image;
  });
  let decode;
  globalThis.Image = class {
    naturalWidth = 64;
    naturalHeight = 64;
    async decode() { return decode(); }
  };
  const h = harness(responses());
  await h.client.listWardrobe();
  decode = () => { throw Error("undecodable"); };
  assert.deepEqual(await h.client.previewSample(ID, 1), fail("invalid"));
  const switched = harness(responses());
  await switched.client.listWardrobe();
  decode = () => switched.setEpoch(OTHER);
  assert.deepEqual(await switched.client.previewSample(ID, 1), fail("stale"));
});

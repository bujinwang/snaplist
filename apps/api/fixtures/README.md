# Personal wardrobe ownership fixture (FC2, disconnected only)

`personal_wardrobe.py` is a **disposable local SQLite proof**, not a mounted API,
production repository, wire schema, credential mechanism or applied migration. It
uses only Python's standard library and does not import the seller repository,
settings, routers, photo pipeline, analytics or any provider. Do not enter real
customer data or enable this in application routes. See [ADR-012](../../../docs/ADR-012-fashion-companion-boundaries.md).

## Run the focused fixture tests

From the repository root, use the existing pinned Python test environment:

```sh
python -m pytest --confcutdir=apps/api/fixtures apps/api/fixtures/test_personal_wardrobe.py
ruff check apps/api/fixtures
```

The tests are explicitly invoked outside the seller API test directory, so the seller
`conftest.py` (which can select configured database backends) is not imported. No
ambient database URL, migration, provider, network, simulator or user data is needed.
Each test supplies a newly created temporary root; the repository exclusively creates
a different private subdirectory and SQLite file within that root. Each operation uses
an independent connection in `mode=rw` to that file. The fixture context manager closes
and removes its own directory; tests verify cleanup. This proves durable data across
connection reopen, **not** database process migration, encrypted storage or crash recovery.

## Fixture contract and limits

- `PersonalWardrobeFixture.create(explicit_absolute_temp_root)` always allocates a
  fresh database. `create_owner()` mints a random synthetic owner UUID and private
  capability (`FixtureCaller`); it is not authentication, a client-supplied actor, or
  a real account. `rotate_session(caller)` invalidates its old generation and nonce
  without moving records. All owner operations check the exact capability inside the
  same serialized SQLite transaction (including reads). No claim of multi-host
  transactions or browser/account-switch completion fencing is made.
- `list_wardrobe`, `get_item`, `create_item`, `update_item`, `delete_item` return only
  the scoped owner's records. Create allocates a server-generated globally unique item
  UUID; update and delete require the expected **aggregate wardrobe revision and exact
  item revision**. Create requires the aggregate revision. Availability changes preserve
  an item ID and increment both revisions. Delete clears the payload and leaves a
  permanently nonreusable owner-scoped tombstone (for the lifetime of the fixture).
  A foreign, missing or deleted item ID yields the same not-found result. SQLite PK,
  check constraints and triggers reject duplicate allocation (including replace), ID or
  owner transfer, tombstone resurrection, and physical item-row deletion. All identity
  columns are explicitly non-null and identity guards are null-safe. Numeric metadata
  checks require integer storage classes and legal bounds after SQLite affinity
  conversion; Python entry points separately require exact input types. The fixture
  is not a defense against an arbitrary process with write access to the SQLite file.
- `get_profile`, `set_profile`, `clear_profile` use a separate monotonically advancing
  profile revision. Clearing absent profile is not silently rewritten. `export_owner`
  returns own active item copies, own payload-free tombstones and current profile from
  one transaction as a Python object. No file is exported, shared or sent. Neither
  operations nor export reveal a capability nonce or foreign records.
- Item fields are an exact subset of the local style domain: name, category, color,
  warmth, styles, occasions and availability. Profile fields are `preferredColors`,
  `preferredStyles`, `avoidColors` and explicit `budgetCad` (nonnegative, two decimal
  places, bounded). No inferred attributes, calendar, location, weather context, raw
  photos, creator/tradition fields, explicit sensitive namespaced tags, seller item IDs,
  purchase or provider data. Free text may still contain private details: synthetic
  data only here, and real-data privacy review before use. Plain JSON values, finite
  counts, fixed shapes, canonical compact encoding and bounded revisions are enforced.
- Capacity limits: 32 synthetic owners, 5,000 item IDs (including tombstones) per owner,
  bounded tags/labels and revisions. No silent history eviction. An injected failure
  after mutation but before revision bump rolls back the transaction; concurrent edits
  with the same aggregate revision cannot both succeed. Unexpected malformed stored
  payloads are refused rather than silently overwritten.

Logical deletion removes the payload from the active row but **does not** prove secure
physical erasure of SQLite pages, backups or derived assets. Tombstones are necessary
for ID non-reuse; real retention/deletion handling and data export policy are separate
review gates. The fixture intentionally does not model verified server auth or RLS,
provider storage, raw image lifecycle, live account merge, notification, purchase,
marketplace export, billing or deployment. No production database migrations are applied.

## Connected local HTTP fixture (synthetic test runner only)

`personal_wardrobe_http.py` adds a narrow synchronous JSON transport, **not a
production app mount, authentication service, live browser endpoint or deployment**.
The runner explicitly allocates the repository with a fresh temporary root and
mints synthetic capabilities. `serve_wardrobe_fixture(repo, caller)` opens a new
IPv4 listener on 127.0.0.1 with port 0 (OS-assigned ephemeral port), returns its
`FixtureEndpoint(base_url, generation, instance)`, then shuts down its own listener
on leaving the context. Repository credentials and owner IDs never enter browser
state or request bodies. Each listener is permanently scoped to exactly one
runner-selected synthetic capability. The public per-listener random instance
and generation headers fence accidental stale clients, not malicious local users.
Trusted-host loopback is **not** an authentication or tenant isolation boundary.

Run both fixture test modules with the existing environment:

```sh
python -m pytest --confcutdir=apps/api/fixtures apps/api/fixtures -o addopts='' -q
ruff check apps/api/fixtures
```

Every request uses the exact loopback Host and two public freshness headers:
`X-Fixture-Generation: <generation>` and `X-Fixture-Instance: <instance>`. There is
no inferred scope, query route, capability field, owner selection, CORS allowance
or external origin access. No JSON body on reads; mutation bodies use
`Content-Type: application/json` and strict exact keys, bounded to 64 KiB.
Unexpected keys, malformed JSON, duplicate keys, unsupported methods or stale
headers are refused. Canonical lowercase UUID paths are generated by the repository.
No seller records or sensitive profile fields are accepted.

| Method and path | Body keys | Success |
| --- | --- | --- |
| GET /wardrobe | none | 200 wardrobeRevision, items |
| POST /wardrobe | item, expectedWardrobeRevision | 201 wardrobeRevision, item |
| POST /wardrobe | sample (exactly `"blue-tee"`), expectedWardrobeRevision | 201 wardrobeRevision, item (metadata only) |
| GET /wardrobe/{id} | none | 200 item with id/revision |
| PUT /wardrobe/{id} | item, expectedWardrobeRevision, expectedItemRevision | 200 wardrobeRevision, item |
| DELETE /wardrobe/{id} | expectedWardrobeRevision, expectedItemRevision | 200 wardrobeRevision, deleted id/revision |
| GET /profile | none | 200 profileRevision, profile |
| PUT /profile | profile, expectedProfileRevision | 200 profileRevision, profile |
| DELETE /profile | expectedProfileRevision | 200 profileRevision, null profile |
| GET /export | none | 200 coherent own snapshot, tombstones, profile |

Errors are fixed JSON `{"error":"code"}`: 400 invalid body/record/revision,
403 invalid Host/Origin or stale scope/listener, 404 not found (including foreign
and deleted items), 405 method, 409 revision conflict/capacity, 413 body too large,
415 non-JSON media type, 408 timeout, or 500 fixture_failure_reload. Never
automatically retry a mutation after a conflict, timeout or transport failure:
the response may have been lost after committing; reload exact scoped revision
and records, then require a fresh explicit action. Old capabilities are refused
transactionally after rotation, including on old listeners. A restart of the
HTTP listener over the *same open disposable repository* retains data across
SQLite connection reopen; newly allocated repositories are intentionally empty.

For a future browser harness, use a dedicated **same-origin test-only** runner
that routes to its fixed fixture listener and inserts the public freshness
headers. Do not enable CORS or expose the synthetic owner capability. Bind
freshness checks to the active harness instance on *response consumption* as
well; an old response may finish before revocation. This fixture does not include
that browser/transport adapter, real authentication, process recovery, secure
storage, production API, data migration or a live provider. Never ingest real
user data or run on a shared/untrusted host.

### Same-origin browser fixture runner and typed client

`personal_wardrobe_browser.serve_browser_fixture(repo, caller, static_root)`
starts a **second** dedicated ephemeral IPv4 loopback listener to serve an
explicit absolute, generated synthetic test build containing `index.html`. No
production app entry is mounted. It serves only exact files under that root
(no directory listings, query routes, traversal or symlinks) and the fixed
`/__wardrobe_fixture` paths from the table above. The runner owns and shuts down
both listeners, but the explicitly supplied disposable repository remains open
for subsequent synthetic reload/restore tests. Do not pass an actual app source
tree or customer content as the static root.

The runner yields only `BrowserFixtureEndpoint(base_url, epoch)`. The public,
random `epoch` is an instance freshness fence, not an owner, secret or
authentication grant. Playwright must explicitly inject that public value and
the exact loopback origin into its test-only entry; no storage, URL query or
ambient settings provide a fallback. The browser client is
`apps/mobile/test/wardrobe-fixture/client.ts`, compiled/injected only into
an explicit synthetic browser harness:

```ts
createWardrobeFixtureClient({
  origin: explicitRunnerOrigin,
  epoch: explicitRunnerEpoch,
  getCurrentEpoch: () => currentViewEpoch,
  fetchImpl: window.fetch.bind(window),
});
```

Leave `currentViewEpoch` null for no active fixture; invalidate it on view
exit or scope switch. Create a fresh runner/client for another scope. The
client sends only the public `X-Fixture-View-Epoch`; the relay checks it and
inserts the backend's fixed generation and listener instance headers
server-side. Server-side owner capabilities are never returned. The relay
accepts only the same-origin Host/Origin and exact method/path set; no external
origins, redirects, CORS, hidden credentials, dynamic proxy target, or caller
selection. The response includes the runner's public epoch, and the client
checks it against its active view before and after parsing. Response data,
identities and mutation revision transitions are validated before delivery.
Mutations are serialized with no automatic retry. A conflict or uncertain
mutation blocks further writes on that resource until an explicit scoped
list/profile/export reload. The UI must still check its active view epoch
before applying a resolved result, and clear view state on switch.

The client yields `{ok:true,value}` or `{ok:false,reason}` with narrow fixed
reasons: stale, conflict, invalid, unavailable, not_found, reload_required.
Use the response fields from the table above. `listWardrobe`, `getItem`,
`createItem`, `updateItem`, `deleteItem`, `getProfile`, `setProfile`,
`clearProfile`, `exportWardrobe` are the only transport methods; never pass
owner IDs, user data, tradition/creator fields, photos or sensitive context.
Exports are data objects only, not filesystem or sharing operations.
Responses beyond 16 MiB are refused in this synthetic browser proof; it is
not a bulk export transport. These local fences do not establish real auth,
online access controls, encryption, process recovery or multi-client security.

```sh
python -m pytest --confcutdir=apps/api/fixtures apps/api/fixtures -o addopts='' -q
cd apps/mobile && node --test test/wardrobe-fixture-client.test.mjs
```

## Generated garment image smoke test

From the project root with the pinned test dependencies, run
`python -m pytest --confcutdir=apps/api/fixtures apps/api/fixtures -k generated_png`.
No environment variables, credentials, network listener or external store are required.
For a local round trip in the same Python process:

```python
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID
from apps.api.fixtures.personal_wardrobe import PersonalWardrobeFixture

with TemporaryDirectory() as root, PersonalWardrobeFixture.create(Path(root)) as repo:
    account = repo.create_owner()
    receipt = repo.create_sample_top(account, 0)
    item = receipt["item"]
    png = repo.read_sample_png(account, UUID(item["id"]), expected_item_revision=item["revision"])
    assert png.startswith(b"\x89PNG")
```

This opt-in Python fixture generates one fixed blue shirt illustration (64×64 RGB PNG,
8 KiB cap) and stores it in the same transaction and row as the new item. No uploads,
paths, seller assets, URLs or device photo permissions. Manual creation remains image-free.
List, item, mutation and export responses remain metadata-only. The isolated relay allows
GET `/wardrobe/{id}/preview/{revision}` with the current view epoch. Only the owner can
read an active sample. The response contains id, revision and a base64 PNG verified
against the fixed generator. No public link, upload or production route is provided.
Read each sample separately with a current synthetic session and matching item revision.
Any item edit or deletion clears its image atomically. Rotation rejects the old session
but preserves access for the new session. Previously returned bytes cannot be recalled.

This exercises local authorization and logical deletion only. It does not verify hosted
account identity, physical erasure, signed links or real photo handling. Keep the
Postgres candidate unmounted and use only disposable synthetic accounts.

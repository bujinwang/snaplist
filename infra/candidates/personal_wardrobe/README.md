# Unmounted Postgres personal wardrobe candidate

**Do not apply this to an existing database, staging, Supabase project, or
production migration runner.** This is a reviewed-design candidate to bridge the
synthetic SQLite proof toward the separate durable companion domain in
[ADR-012](../../../docs/ADR-012-fashion-companion-boundaries.md). It lives
outside `infra/migrations`. No application route, setting, grant to existing seller
tables, external provider, billing change, or real user data is introduced.

## Why this boundary

The existing seller database uses `public.items`, `public.profiles`, usage/job/
asset ledgers and `auth.uid() = user_id` policies; its v1 contracts, quota and
anonymous merge canNOT be repurposed for wardrobes. The existing application
also has verified JWT and explicit unverified local-dev caller modes, and a
service-side repository path. Do not silently route companion records through
seller inventory, anonymous merge, the service-role client, or local-dev subject
headers.

This candidate uses a separate non-public-schema ownership boundary:

- `wardrobe_private.owner_state`: stable verified UUID, aggregate wardrobe
  revision, separate profile revision, optional minimal profile JSONB.
- `wardrobe_private.items`: database-generated immutable UUID, same verified
  owner, item revision, deleted flag, and minimal private item JSONB. Deletion
  logically clears the payload and retains the UUID/revision tombstone.
  The global primary key, no direct DELETE grant and immutability trigger retain
  identities; no overwrite/upsert, resurrection, owner transfer or row eviction.
- Both tables have forced RLS policies for a dedicated `NOLOGIN NOINHERIT
  NOBYPASSRLS` function owner, which is *not* the owner of the tables. The
  authenticated role has no private-schema/table privileges. Only the three
  narrow candidate functions are executable by that role. `anon`, public,
  and the service role receive no candidate table/function grants. The
  function owner can insert only owner/payload columns and update only
  revision/payload/deleted/profile columns; no DDL, direct DELETE, ID update or
  seller access is needed. SQL statements explicitly filter by `auth.uid()`,
  even with RLS, and all routines use an explicit restricted search path.
- The gateway, **not any user-supplied owner UUID or arbitrary SQL GUC**, must
  establish the verified `auth.uid()`. The local auth shim is a test only;
  direct login as authenticated or the definer role is never a client
  authentication mechanism. The candidate does not grant anything to
  `authenticator`, expose a PostgREST schema, connect to a provider, or implement
  SDK token transport.

## Narrow SQL contract (not a frozen API/wire contract)

Future API types and routes require separate ADR approval and synchronized
schemas. The following are explicit candidate SQL operations, with no
owner/session identifier argument:

| Function | Inputs | Result |
| --- | --- | --- |
| `wardrobe_candidate.export_owner()` | none; verified subject only | coherent own `wardrobeRevision`, `profileRevision`, `profile`, `items`, `tombstones` JSONB; empty if no records |
| `write_item('create', NULL, item, expectedWardrobeRevision, NULL)` | manual confirmed item | new UUID, item rev 1, bumped wardrobe rev |
| `write_item('update', itemId, item, expectedWardrobeRevision, expectedItemRevision)` | exact own active ID + revisions | new owned item snapshot, both revs bumped |
| `write_item('delete', itemId, NULL, expectedWardrobeRevision, expectedItemRevision)` | explicit deletion, exact own active ID + revisions | bumped wardrobe rev and payload-free deleted id/rev |
| `write_profile('set', profile, expectedProfileRevision)` | explicit current profile rev | bumped profile rev and exact stored profile |
| `write_profile('clear', NULL, expectedProfileRevision)` | explicit reset | bumped profile rev and null profile; absent profile is not silently overwritten |

A read does not allocate an owner row. Writes initialize only the active owner,
hold an exclusive row lock on that owner's aggregate, verify revisions, update
one row and the aggregate in one transaction. Conflicts reject the request;
foreign, missing or deleted ID gets the same `P0002 item_not_found`. SQLSTATE
`P0001 revision_conflict`, `22023` invalid input, `28000` missing subject,
`54000` capacity are internal candidate errors; map them to fixed nonrevealing
separately versioned wire errors later. A failed/missing response may have
committed; never automatically retry a mutation, reload the authoritative
scope/revisions then require a fresh explicit action.

Each owner is bounded to 5,000 item identities including tombstones. Revisions
are nonnegative integers (item revision ≥1), bounded to JS safe integer range.
An owner state revision must increment one lane only, item revision increments
exactly one, and tombstones are final. The export is one stable SQL statement
snapshot, no file/share. Future interactive list/read can be optimized with
separate reviewed bounded projections/pagination rather than exposing arbitrary
query filters. The minimal candidate excludes an unbounded custom SQL query API.

Item JSONB accepts exact name/category/color/warmth/styles/occasions/availability
keys, bounded strings/counts and exact enum/boolean values. Profile accepts
explicit preferredColors/preferredStyles/avoidColors/budgetCad as exact
nonnegative CAD amount ≤1M and at most two decimal places. No event/context,
location, calendar, weather, shopping/provider/purchase, seller ID, real
photograph, preference inference, tradition or creator field or explicitly
namespaced sensitive tags. This does **not** detect sensitive information in
arbitrary free text; do not collect real data without reviewed purpose, consent
and input controls. SQL validates normalized JSONB values; wire validation still
must reject original duplicate JSON keys, ambiguous numeric representation,
malformed Unicode, oversized content, and extra fields before SQL decoding.

## Required product/security decisions before activation

1. **Verified identity, session and transport.** Decide the supported gateway
   (e.g. scoped Supabase JWT/PostgREST inside the reviewed API), validate actual
   issuer/audience/role/expiry/revocation behavior and establish the verified
   subject; test in an explicitly authorized non-production project. Never use
   the existing generic service-role credentials to impersonate subjects, never
   set the subject from a client body/header, and never enable this in local-dev
   or unconfigured auth. The SQL role alone is not proof of a verified session.
   Account-switch/sign-out and in-flight request/response generation fences must
   remain in the application and UI; local SQL shim cannot prove them.
2. **Account lifecycle and retention.** The owner UUID has intentionally no
   foreign key to seller profiles/auth.users; neither seller merge nor provider
   deletion may silently move or erase these records. Permanent tombstones
   currently retain owner UUID and IDs; that is not anonymous and may conflict
   with erasure obligations. Resolve genuine account deletion (including how
   owner links and non-reusable IDs are retained or deidentified), revocation,
   verified anonymous→registered handling, lifecycle completion reporting,
   backup/PITR and derived-cache deletion before migration. Logical item deletion
   and profile clearing do **not** prove physical erasure from MVCC, backups,
   logs or indexes. This candidate deliberately disallows owner deletion.
3. **Real database grant/exposure review.** Check actual migrated Postgres
   version, Supabase-managed role membership/default grants/PUBLIC privileges,
   RLS and ownership, schema exposure, connection-pool semantics, function
   configuration and non-admin privileges. The disposable test is vanilla
   PostgreSQL 18 with a shim, not evidence for real Supabase. Migration actor
   privileges, role/schema name conflicts and deploy/rollback must be reviewed.
   Database administrators may bypass permissions and disable constraints;
   this is not a boundary against them.
4. **API/privacy/resource gates.** Freeze new companion-only validated wire
   contract, scoped error mapping and no raw request logging, explicit user
   actions for export/reset/delete, capacity/rate/response limits, safe bounded
   pagination if necessary, and mobile state fences. Verify every scenario
   against synthetic inputs before approved real data. Do not enable
   photo/asset, learned style, culture/creator, calendar/weather, seller bridge,
   affiliate or billing without separate provenance/consent/lifecycle gates.
   No production application path is present or ready to activate here.

## Verified disposable-only run

```sh
infra/candidates/personal_wardrobe/verify_disposable.sh
```

This is the only supplied runner. It refuses non-local Docker endpoints and
uncached images; uses the previously pinned Postgres image, `--pull never`,
network none, no host ports/bind mounts, tmpfs, private Unix socket with
`listen_addresses=''`, and a newly created container only. Applies the existing
v1 migrations plus this candidate **only inside that disposable fixture**.
No ambient database URL, psql host, hosted account, credentials or customer data.
The synthetic integration checks scope, missing subject, direct access/grant
denial, RLS even under definer role, exact revisions, validation, logical delete,
immutable tombstones, coherent export, rollback and unchanged seller rows/usage.
Two independent database sessions compete on one expected revision: exactly one
commits. It tears down and verifies removal of only its own container. No real
PostgREST, live auth, actual migration or retention-policy verification is claimed.

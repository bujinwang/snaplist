# SnapList backend billing safety handoff

Scope: isolated PR79 head aab27e9 worktree, no changes to the frozen
contract or WorkBuddy branch. No actual Stripe API/merchant/customer
payment, existing DB, deployment or production credential was used.

## Shipped

- Environment/key compatibility rejects test keys in production, live
  keys in nonproduction, unknown/implicit ENV and non-server keys.
- Profiles RLS must be enabled in the billing schema capability query.
  DB probe exceptions fail closed, with no raw driver diagnostics.
- Checkout validates existing configuration/auth/mode/schema, but does
  not call Stripe. A free seller with complete configuration receives
  the existing 503 error envelope; paid seller remains conflict-only.
- Webhook verifies raw HMAC/timestamp and deployment mode before any
  potential state handling. No event receipt or plan grant/downgrade is
  persisted; every otherwise valid event returns 503 until activation
  safety is reviewed. Removed metadata-only plan dispatch rather than
  leaving it behind a configurable bypass.
- /readyz reports billing mode, base-schema and activation separately.
  Base-schema readiness does not mean payment acceptance is ready.
- Read-only price verification helper remains available for future
  explicitly approved provider checks; tests mock the transport.

## Required design before removing activation hold

This is a follow-up design, **not implemented**. Review/approve as one
durable billing change with migration and real synthetic concurrency,
ordering and failure tests.

1. Establish a dedicated billing ledger with a persisted server-generated
   attempt and one nonterminal recurring Checkout reservation per seller.
   Use a database uniqueness constraint plus per-seller transaction lock,
   not just a client Idempotency-Key or in-process lock. Reject concurrent
   distinct attempts; repeated requests for the same authorized persisted
   attempt reuse the same Stripe idempotency key. Store expected plan,
   price ID, USD amount/currency, mode, and approved merchant account.
   Reserve before any provider request, make the provider request outside
   long-lived DB transactions, then bind exact returned session/customer/
   subscription IDs. Record uncertain results; don't release a reservation
   or start a fresh subscription until authoritative reconciliation confirms
   no active/possibly-created provider subscription. Stripe idempotency
   alone is time limited and not a durable duplicate-payment guarantee.
2. Authenticate real deployed sellers with verified Supabase JWTs; keep
   nonproduction fixtures isolated from production database, Stripe
   account, mode and keys. Mode/key checks alone don't establish data/tenant
   segregation. No local-dev identity header may initiate actual provider
   billing. Confirm account/key separation and price mapping independently.
3. Signed webhook verification proves provider delivery, **not** a binding
   to the current seller's subscription. Match exact persisted seller,
   session/customer/subscription IDs, configured provider account/mode,
   expected price/plan, amount/currency and billing period. Verify
   authoritative provider subscription/line details as needed; never
   derive grants solely from client reference or metadata. Fail closed for
   missing/inconsistent attribution; don't consume a relevant unbound event
   as processed. Review exact Stripe API event version and account identity.
4. Deduplicate event IDs and record adjudication transactionally with
   entitlement state. Delivery is unordered; event-created timestamps
   alone cannot determine latest subscription state. Reconcile against
   authoritative current subscription/paid period and state, use conditional
   state transitions, and test replay across restart/processes.
   An old cancelled/deleted subscription must not downgrade a newer
   active subscription; an old paid event must not restore a cancelled
   subscription. Treat provider charge/refund/dispute/reversal separately.
5. Review RLS, service-role/column privileges and seller read/write
   isolation for new ledger; the base schema query verifies RLS enabled
   and existing permissions, not all policy semantics. Add isolated real
   PostgreSQL tests for cross-process reservation, uncertain creation,
   replay/order, conflicting price/customer/account IDs, mode, and
   transactional receipt/entitlement consistency. No payment route
   reactivation until independent review and operator/provider test approval.

## Verification

Initial offline dependency restore was blocked on an uncached existing
locked optional PostgreSQL wheel (no new dependency):
```
error: Failed to download `psycopg-binary==3.3.8`
  cause: Network connectivity is disabled, but the requested data wasn't found in the cache
```
The same already-locked package installed from official PyPI in the private
worktree with a sanitized environment. No credential workaround.

Targeted offline tests (private SQLite, no SNAPLIST_TEST_PG):
```
69 passed, 4 skipped, 1 warning in 0.51s
```
The skip count is not a pass; these are PostgreSQL-dependent pytest cases.

Separate actual PostgreSQL 18.7 ARM64 capability probe, pinned disposable
container with no network/host port/host bind, existing migrations
0001–0006 via private Unix socket. Never invoked destructive pg_setup:
```
PASS: full base-schema probe on fresh 0001–0006
PASS: profile RLS disabled -> readiness query returns no row
PASS: profile RLS restored -> readiness query returns one row
Disposable DB removed: a7c13f9ad0da
```
Reproduce only with the already-local pinned image:
`apps/api/tests/verify_billing_schema_disposable.sh`.
No hosted Supabase compatibility or full Postgres API suite inferred.

Ruff changed files:
```
All checks passed!
```

Full sanitized baseline `make test` completed with exit 0 (private
temporary HOME/storage, SNAPLIST_DB=:memory:, no ambient credentials or
SNAPLIST_TEST_PG). The JS workspace test command passed, including this
observed mobile summary:
```
apps/mobile test: ℹ tests 203
apps/mobile test: ℹ pass 203
apps/mobile test: ℹ fail 0
apps/mobile test: Done
```
Python baseline output:
```
1220 passed, 14 skipped, 1 xfailed, 1 warning in 122.77s (0:02:02)
```
The skip/xfail counts are reported, not counted as passes. Backend line
coverage: UNMEASURED (no coverage dependency was added). The requested
billing scope was exercised with real in-process HTTP requests; no new
local listener/HTTP transcript acceptance for unrelated upload/quota
features was claimed.

## Release status

Billing is **blocked**, not accepted. No real Stripe checkout/Stripe
sandbox provider acceptance was attempted. Keep production payment
collection disabled; no success-shaped placeholder or config bypass.
Next: review the durable reservation and event reconciliation design
above before implementing the separate migration and provider test.

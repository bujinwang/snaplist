# apps/mobile

Expo SDK 51 / React Native scaffold. Owned by the **mobile** role — E6 in `docs/PLAN.md`.

**Status: E6-T1 done** — app shell, Capture/Review router, anonymous Supabase auth (mock fallback),
and the analytics emitter (frozen vocabulary) are implemented. `Capture` and `Review` screens are
placeholders; E6-T2/T3 build the real flows. The web landing page is a separate scaffold in
`apps/web` (E7-T5).

Run from the repo root (pnpm workspace):

```bash
pnpm install                          # once; note registry may refuse tarballs — see HANDOFF-mobile.md
pnpm --filter mobile lint             # tsc --noEmit, the gate
pnpm --filter mobile web              # renders in a browser, useful for design review
pnpm --filter mobile start            # expo dev server (needs a device or simulator)
```

`API_BASE` comes from `app.json` `extra` via `expo-constants`, never a hardcoded string. With
`API_BASE` unset the app runs in **mock mode**: every screen renders with fixture data and analytics
is a no-op sender, so design review needs no backend.

`index.ts` is the entry point instead of `expo/AppEntry.js` because pnpm hoists `expo` to the
workspace root and AppEntry's `../../App` import would resolve outside the app.

### Export request lifetime (local safety regression)

Export now holds one in-memory request lease across screen navigation and
remount, not just a button-local busy flag. Leaving Export or changing its
explicit draft invalidates the original request synchronously; a queue
commit that changes the selected garment, its attributes/assets, server/job
binding or readiness also invalidates it, even if the old value is restored
before the response returns. A changed local account invalidates the outcome.
New export attempts wait until the previous promise settles. Once the local
intent is invalidated, its server response cannot initiate share/clipboard
delivery or mark the changed selection as successfully exported. Visible CSV,
errors and quota walls are scoped to the matching local intent, including a
completed quota outcome after a same-screen selection change.

Already-sent server requests and OS share/clipboard operations cannot be
recalled by this UI. Their potentially completed effects are not counted as
a current export success after invalidation; the seller may need to inspect
any share or clipboard already initiated. This is conservative client-side
presentation/request safety, not server cancellation, backend idempotency,
account isolation, delivery auditing or actual marketplace-file validation.

The guarded export waits for asynchronous credentials and checks the same
local selection, AuthProvider-observed user ID and captured auth source again
synchronously just
before invoking fetch. A changed/missing source, source reconfiguration
(including restoration), or known local user-ID mismatch fails closed: no
new POST, share/copy, server preview or delivered event (an attempted tap still
records the click). The source is paired with
the resolved credentials only for this guarded path; ordinary endpoints and
wire payloads are unchanged. A request already handed to fetch or native
delivery cannot be recalled; after dispatch, the existing local intent fence
still governs response delivery. This is not an actual Supabase session-event
subscription, a monotonic user-identity epoch, or verification that a token
belongs to an observed identity; provider-side and unobserved identity
changes still require separate integration testing. Server-side authentication,
ownership, request idempotency and account isolation remain release gates.

The live **single-item** response is checked at runtime before any new native
share/clipboard action, delivered event or server CSV preview. The exact
response metadata must name only the requested server item at zero-based
data-row index 0, have no refusals, and include the required string arrays.
The CSV must have a nonempty, distinct-column header and one nonempty logical
data record of matching width, with valid quoted-field escaping. The parser
handles quoted commas, doubled quotes, embedded LF/CRLF and a terminal record
delimiter; it refuses malformed quotations, extra/blank data records and
mismatched column counts. A malformed success response gives only a generic
failure, not its IDs, metadata or CSV. Valid bytes are preserved verbatim.

This proves metadata reconciliation and structure only: the file can still
contain a wrong garment's data if the server falsely labels it with the
requested ID. The client does not independently verify server auth, source-cell
integrity or marketplace uploadability. Exact marketplace header text is
mapper-owned, may evolve, and some templates are explicitly unverified
(CONTRACTS §5); the local guard does not duplicate or claim those headers.
Backend response and account integrity and marketplace-file validation remain
separate integration gates.

A request that never settles remains locked for that in-memory session.
The local CSV preview is expressly an illustration, not a verified live
marketplace file; mock mode simulates only and writes/publishes nothing.

Verification: pinned Node 22.23.4/pnpm 12.16.1 locked offline install; full
mobile tests and TypeScript check. Deferred client/delivery test doubles
exercise navigation/re-entry, duplicate press, changed and restored garment,
stale success/error and actual prior delivery completion. Deferred credential
fixtures verify local route invalidation, known user mismatch, source replacement/
restoration and stale source before dispatch using the actual API client with a
recording fetch double (no real network). Structural response
fixtures and the real shared CSV writer (compiled locally) check metadata and
logical-row guards without a live export. Pure tests plus
screen-wiring checks do not exercise React Native on a device or real OS
share/clipboard behavior. No live backend, real photos, external services or
marketplace publication used.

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
New export attempts wait until the previous promise settles. An obsolete
server response cannot initiate share/clipboard delivery, show stale
output or quota failure, or mark a different item as successfully exported.

Already-sent server requests and OS share/clipboard operations cannot be
recalled by this UI. Their potentially completed effects are not counted as
a current export success after invalidation; the seller may need to inspect
any share or clipboard already initiated. This is conservative client-side
presentation/request safety, not server cancellation, backend idempotency,
account isolation, delivery auditing or actual marketplace-file validation.
A request that never settles remains locked for that in-memory session.
The local CSV preview is expressly an illustration, not a verified live
marketplace file; mock mode simulates only and writes/publishes nothing.

Verification: pinned Node 22.23.4/pnpm 12.16.1 locked offline install; full
mobile tests and TypeScript check. Deferred client/delivery test doubles
exercise navigation/re-entry, duplicate press, changed and restored garment,
stale success/error and actual prior delivery completion. Pure tests plus
screen-wiring checks do not exercise React Native on a device or real OS
share/clipboard behavior. No live backend, real photos, external services or
marketplace publication used.

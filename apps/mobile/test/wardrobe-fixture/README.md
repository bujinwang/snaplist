# Dedicated browser fixture workspace

This entry is **not SnapList's normal app**. It is a disposable synthetic-only
UI backed by the scoped loopback wardrobe fixture. Normal `index.ts`, `App.tsx`,
Style, seller routes, package main and app configuration never import or enable it.

The test builds a separate scratch Expo project containing only this entry,
the fixture client/UI and the shared style engine. It does not rewrite the
actual app package or reuse the user's running preview. Use cached dependencies
and a fresh empty destination, not an application release directory:

```sh
OUT="$(mktemp -d)"
apps/mobile/test/wardrobe-fixture/export-web.sh "$OUT"
# Run from repo root with the existing pinned Python and cached Playwright/Chromium.
PYTHONPATH="$PWD:${PYTHONPATH:-}" python apps/mobile/test/wardrobe-fixture/browser-acceptance.py \
  --dist "$OUT" --chromium-executable /path/to/cached/chromium
```

The acceptance runner starts ephemeral loopback listeners with an explicit
temporary SQLite fixture, synthetic caller and generated web build. It injects
the public view epoch into a fresh local headless browser context. Absent epoch,
non-loopback origin or malformed epoch prevents client initialization; the test
entry cannot discover a live backend. The server capability and generation
remain inside the relay. No local/session storage, normal app account, seller
data, real customer entries, photo/camera, external services or deployment is
allowed. The runner shuts down all listeners and removes its own disposable
database. The caller controls removal of the generated static output.

The screen starts unloaded. Explicit Load reads an owner-scoped transactional
object snapshot, with no OS export/sharing. Create, edit, availability and delete
use generated garment choices and exact server revisions/IDs; save or clear a
generated profile separately. After a write, the UI requires an HTTP readback
that matches the returned receipt (including the exact delete tombstone).
A stale, conflict, unavailable or mismatching read clears the visible snapshot;
no sample/local-data fallback, automatic retry or assertion that a failed
readback means no write. The shared recommendation engine receives only active
server-read items, stripped of transport revision metadata, plus the stored
profile and fixed fictional context. Reloading the browser starts unloaded
again; explicit read restores the stored fixture data.

Tests verify malformed/missing initialization, actual HTTP CRUD, generated
profile, restored owned-item outfits, unavailable garment suppression,
revisions, conflict and rotated scope, separate owner isolation and cleanup.
This is a test of synthetic HTTP persistence and an isolated web UI, **not**
production authentication or RLS, secure deletion, deployment, persistence for
the normal Style screen, actual user consent, native device or real customer
data-handling evidence.

### Generated image smoke check

With no top in the disposable wardrobe, choose **Create blue tee with private generated PNG**.
The client posts only the fixed sample name and wardrobe revision. The fixture generates
the image locally. Choose **Preview generated tee** to request the private PNG for
the current item revision. Check that **Hide preview** removes it, then preview again
and reload the workspace. The preview should be closed. Editing or deleting the tee
clears the stored image. The isolated DayAttire fixture has no upload or sharing action.
The browser receives image bytes on demand. Closing a preview cannot revoke bytes
already delivered, and a server session change is checked on the next request.

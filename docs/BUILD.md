# BUILD — mobile config injection, EAS profiles, and versioning

Scope: `apps/mobile/`. This file covers how a **real** build receives its backend URL and
Supabase credentials, how the EAS profiles are laid out, and how version numbers are set.

## What was broken

`apps/mobile/app.json` ships `expo.extra` hardcoded to empty strings, and
`apps/mobile/src/lib/env.ts` reads config **only** from
`Constants.expoConfig.extra`. There was no `eas.json`, no documented way to inject
`API_BASE` / `SUPABASE_URL` / `SUPABASE_ANON_KEY`, and no version strategy. A production
build therefore shipped empty `extra`, `hasApi`/`hasSupabase` were false, and the app ran
in mock mode forever.

The fix keeps `app.json` as the static base and adds `apps/mobile/app.config.js`, which
imports it and overrides only `expo.extra` from the build environment.

```
process.env.API_BASE ─┐
process.env.SUPABASE_URL ─┤   app.config.js (Node, build time)
process.env.SUPABASE_ANON_KEY ─┘        │
                                        ▼
                         expo.extra.*  baked into the build
                                        │
                                        ▼
                 src/lib/env.ts  ← Constants.expoConfig.extra
```

## Environment variables

| Variable | `extra` key | Used by | Secret? |
|---|---|---|---|
| `API_BASE` | `apiBase` | live API calls (`hasApi`) | no |
| `SUPABASE_URL` | `supabaseUrl` | Supabase client (`hasSupabase`) | no |
| `SUPABASE_ANON_KEY` | `supabaseAnonKey` | Supabase anon client (`hasSupabase`) | ships in the bundle by design; still treat as a credential |

The names match the repo's `.env.example` and the existing `app.json` keys.

**Why plain names, not `EXPO_PUBLIC_*`.** `EXPO_PUBLIC_` is required only when bundled
client code reads `process.env.EXPO_PUBLIC_*` directly, because Expo inlines those at
bundle time. `app.config.js` runs in **Node while Expo resolves the config**, before
bundling, so plain `process.env` is the correct source. The values are then baked into
`expo.extra`, which the app already reads through `expo-constants`. No app source changed.

**Precedence:** non-blank environment value → `app.json` value → `""`.
With no variables set, the resolved block is exactly the current one:

```json
{ "apiBase": "", "supabaseUrl": "", "supabaseAnonKey": "" }
```

so local dev, CI, and the web render stay in mock mode. A blank/whitespace-only variable
is treated as unset.

The resolver lives in `apps/mobile/config/extra.js` (pure CommonJS, no Expo import) and is
covered by `apps/mobile/test/app-config.test.mjs`.

## Local development

Nothing is required; mock mode is the default:

```bash
cd apps/mobile
npx expo start            # Expo Go / web; all screens render with mock data
```

To exercise the live client locally, export the three variables in the shell (or use an
`apps/mobile/.env` that Expo loads) and restart the dev server:

```bash
API_BASE=http://localhost:8000 \
SUPABASE_URL=http://127.0.0.1:54321 \
SUPABASE_ANON_KEY=<local supabase anon key> \
npx expo start
```

`supabase start` prints the local URL and anon key. Do not commit them.

## EAS profiles (`apps/mobile/eas.json`)

| Profile | Distribution | Env source | Purpose |
|---|---|---|---|
| `development` | internal (APK / ad hoc iOS) | EAS environment **`development`** | Build that points at the dev backend for tester phones. |
| `preview` | internal (APK / ad hoc iOS) | EAS environment **`preview`** | Release candidate on a device; store-like build, not submitted. |
| `production` | store (AAB / App Store) | EAS environment **`production`** | Store submission; `autoIncrement` is on. |

Each profile names its env source with the `environment` field, so the variables come from
EAS environments (`development` / `preview` / `production`), not from a committed file.
Set them once per EAS environment:

```bash
eas env:create --environment preview --name API_BASE --value https://api-preview.example
eas env:create --environment preview --name SUPABASE_URL --value https://<ref>.supabase.co
eas env:create --environment preview --name SUPABASE_ANON_KEY --value <anon key> --visibility sensitive
# repeat for --environment production
```

(Use `eas env:create --help` for the flags supported by your CLI version.)

`expo-dev-client` is **not** installed (no new runtime dependency was added), so the
`development` profile is an internal release-style build, not a dev-client build with a
developer menu. Local iteration uses `expo start` / Expo Go.

## Credentials and one-time setup still required

These are real external steps, not code:

1. **An Expo account and login** — `npx eas-cli login`.
2. **An EAS project id** — run `npx eas-cli init` from `apps/mobile`. This is a credential
   step; **no project id is invented in this repo.** `eas init` normally writes
   `expo.extra.eas.projectId` into `app.json`; the dynamic config preserves it. If the CLI
   cannot write a dynamic config automatically, add it to `app.json` under
   `expo.extra.eas.projectId` by hand and re-run `npx expo config --type public`.
3. **Apple Developer account** — distribution certificate + provisioning profile
   (`eas credentials`); App Store Connect app record. Multi-day lead time.
4. **Google Play** — app record plus a service-account key for `eas submit`.
5. **Backend values** — a reachable `API_BASE` and the Supabase project URL + anon key
   (RUNBOOK §2). The `service_role` key must **never** go into the mobile build.

Until step 1–2 are done, `eas build` cannot run. That is a documented blocker, not a
faked id.

## Preview build on a device

```bash
cd apps/mobile
npx eas-cli init                 # once
npx eas-cli build --profile preview --platform android   # or ios
```

Install from the build link/QR code, then confirm live mode: the app must call the preview
API and use real Supabase auth rather than the `anon_<uuid>` mock identity. If it still
shows mock data, check that the EAS `preview` environment has all three variables and that
the build log resolved a non-empty `extra`.

## Production build

```bash
cd apps/mobile
npx eas-cli build --profile production --platform all
npx eas-cli submit --platform ios
npx eas-cli submit --platform android
```

The production env source is the EAS `production` environment. Set the real API base and
Supabase project there before building.

## Version strategy

- **`expo.version`** (user-facing semver) lives in `app.json` (`0.1.0` today) and is bumped
  **manually**. `autoIncrement` does not touch it.
  - `patch` (`0.1.x`): bug fixes, no contract/API change.
  - `minor` (`0.x.0`): user-visible features (a completed epic).
  - `major`: only when the product is declared 1.0.
  - Bump `app.json` `version` and `apps/mobile/package.json` `version` together in the
    release commit.
- **`android.versionCode` / `ios.buildNumber`**: `eas.json` sets
  `cli.appVersionSource: "remote"` and the production profile sets `autoIncrement: true`.
  EAS keeps these counters remotely and increments them on each production build, so the
  same `version` can be rebuilt without a store rejecting a duplicate build number.
- **Without EAS** (a local release build): `app.json` has no `versionCode` / `buildNumber`,
  so both default to `1`. Set them explicitly in `app.json` before each store upload, or
  the second submission is rejected as a duplicate.
- Do **not** put a build number in `app.config.js`; it would shadow the remote counter and
  defeat `autoIncrement`.

## Verification commands (no EAS account needed)

```bash
cd apps/mobile
node --test test/*.test.mjs      # includes the config-resolution tests
npx tsc --noEmit
npx expo config --type public    # shows the resolved extra block
```

With no variables set, `extra` must be the three empty strings; with the three exported it
must contain those values.

## What is NOT verified here

- **No EAS account/login**, so `eas init`, `eas build`, and `eas submit` were not run; the
  project id, Apple/Google credentials, and remote version counters do not exist yet.
- **No device or simulator**: a preview/production build installing and talking to a live
  backend is unproven.
- **`npx expo export` was not run in this worktree** — worktree `node_modules` symlinks
  break Metro hashing (a pre-existing environment limitation, see
  `docs/HANDOFF-mobile.md`). The export remains a manual release gate in the main
  checkout.
- `npx expo config --type public` **was** run here (it needs no network) and is the config
  proof, not a bundle proof.
- CI was not changed; it runs the same mobile tests and `tsc`, so it does not exercise EAS.

### Mobile checkout

Set `STRIPE_CHECKOUT_SUCCESS_URL` and `STRIPE_CHECKOUT_CANCEL_URL` in the
mobile build environment to the same merchant return pages configured on the API.
Only these public URLs are copied into the app. With both URLs and `API_BASE`
configured, Upgrade opens Stripe Checkout for a free account. The app reads
the plan from the API when it returns to the foreground. Configure these URLs
only for distributions where external checkout is enabled.

# RUNBOOK — credentials, environment, and what each one unblocks

Read this before you run anything that talks to a network. Read the bottom half before you
report anything as working.

## 0. The short version

```bash
cd /Users/bujin/Documents/Projects/SnapList
make install                 # no credentials needed
make test                    # no credentials needed
make lint                    # no credentials needed
make evals                   # no credentials needed (prints UNMEASURED)
make dev                     # /health works without credentials; /v1 does not exist yet
```

**Only these four commands are credential-free.** Everything from E5 onward needs at least
Supabase. If a task's acceptance command needs a credential you do not have, the correct move is
`BLOCKED.md` with the verbatim error — not a stub, not a mocked response.

### Activate the venv before you type `python`

`make` targets call `.venv/bin/python` by absolute path, so they are safe. A bare `python` is
**not**: on a machine with several interpreters it resolves outside the venv and fails on
`import pydantic`. Activate first, then the commands in PLAN.md work verbatim:

```bash
source .venv/bin/activate      # python -> .venv/bin/python, 3.11.15
python -c "import apps.api.schemas as s; print(sorted(s.ItemAttributes.model_fields))"
```

`make contract` runs that same check without needing an activated shell.


## 1. Environment file

Copy the template, never commit the result:

```bash
cp .env.example .env       # .env is gitignored
```

`.env` is read by `apps/api/settings.py` (`pydantic-settings`, `env_file=".env"`). Names are
case-insensitive on purpose (`SUPABASE_URL` == `supabase_url`). No secret has a default value in
code — a missing secret yields `""`, and `/readyz` lists the names that are empty (never the
values).

**`ENV` is an explicit opt-in for local-dev auth.** `Settings.env` falls back to `"local"` so an
empty `.env` works, but `apps/api/auth.py:resolve_auth_mode` does not treat that fallback as
consent. Local-dev mode (the unverified `X-SnapList-User-Id` header) is active only when either

* `ENV` was actually provided as `local`, `test`, or `development` (in the environment, `.env`,
  or a `Settings(...)` keyword), **or**
* no cloud credential is configured at all — a genuinely empty checkout, which is how
  `make test` and `make dev` run.

A deployment that sets `SUPABASE_URL`/`SUPABASE_SERVICE_KEY` (or Stripe/FASHN/Modal keys) but
forgets `ENV` is treated as **ambiguous** and gets `503` with
`x-snaplist-auth-mode: unconfigured` on every `/v1` route, rather than silently accepting any
caller-declared uuid. This closes the `POST /v1/account/merge` path where a caller could name a
victim as the merge source. If `/readyz` says `"auth_mode": "unconfigured"` on a deployment, set
the JWT source (preferred) or set `ENV=local` deliberately for a disposable dev box.

Check what is missing at any time:

```bash
make dev &
curl -s localhost:8000/readyz | jq
# {"ready": false, "missing_credentials": ["supabase_url", "supabase_service_key", ...]}
```

## 2. Supabase — `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` (+ `SUPABASE_ANON_KEY`, auth)

**Where to get it**

1. Create a project at <https://supabase.com/dashboard> (region: closest to the sellers, `us-east-1`
   or `eu-west-2`; moving later means a data migration).
2. Project settings → **API**:
   - `SUPABASE_URL` = Project URL (`https://<ref>.supabase.co`)
   - `SUPABASE_ANON_KEY` = `anon` / publishable key — **this one ships in the mobile bundle**
   - `SUPABASE_SERVICE_KEY` = `service_role` key — **server only, bypasses RLS, treat as a root password**
3. **Auth (E5-T5)** — `apps/api/auth.py` verifies bearer tokens two ways; configure one or both:
   - `SUPABASE_JWKS_URL` = `<SUPABASE_URL>/auth/v1/.well-known/jwks.json`. Supabase's current
     projects issue **ES256** tokens, verified against this document (cached for 5 min). This is
     the path to use on a new project.
   - `SUPABASE_JWT_SECRET` = Project settings → API → JWT Settings → JWT Secret. The legacy
     **HS256** flow, verified locally with no round trip. Still supported; `alg` in the token
     picks the verifier, so both can be set at once.
   A token whose `alg` has no configured key source is a 401, and `alg: none` is a 501 — an
   unverifiable algorithm never falls through to "accept".
4. Project settings → **Auth → Providers**: enable Email (magic link) and Apple + Google. Apple
   needs an Apple Developer account (Services ID + key) — that is a multi-day lead time, start it
   the week E6-T1 starts, not the day before demo.
5. Storage → create a private bucket named `items`. Signed URLs only; no public bucket.

**Local alternative** (preferred for tests, so CI never touches a real project):

```bash
brew install supabase/tap/supabase
supabase start                 # prints the local URL + keys; put them in .env
# Apply the numbered SQL files in infra/migrations in order to the local database.
```

**Unblocks:** E5-T1 … E5-T5 (schema, endpoints, storage, auth), E6-T1 (mobile sign-in),
E8-T3 (quota ledger), and every `curl` acceptance in PLAN.md. `/health` and `/readyz` work
without it; nothing that touches data does.

## 3. Stripe Checkout and subscription webhooks

### Prepare PostgreSQL

Use a staging database first. For a new Supabase project, run the numbered SQL files
in `infra/migrations/` through `0004` in order. Confirm the target and a recoverable
backup before upgrading an existing project. Inject its TLS PostgreSQL URL as
`SNAPLIST_DB` in the process environment from the deployment secret store.
Both the API and migration command read this variable directly from the environment.
Keep it out of command arguments, client builds, logs and Git.

From the repository root, run the read-only check with PostgreSQL support installed.

```bash
uv sync --frozen --group pg
.venv/bin/python -m apps.api.billing_db
```

The check exits 1 for an incomplete schema or database error and 2 for missing local
configuration. On a confirmed SnapList database through `0004`, use the migration
role for the first command below, then verify with the API database role.

```bash
.venv/bin/python -m apps.api.billing_db --apply
.venv/bin/python -m apps.api.billing_db
```

The command applies only `0005` (Stripe receipts) and `0006` (seller profile permissions)
in one transaction. It rolls back if verification fails. The API needs a privileged
server connection capable of reading and updating profiles and claiming receipts.
`GET /readyz` reports the PostgreSQL schema checks in `migrations_applied` and
the current mode's database capability in `billing_schema_ready`. Neither proves
Stripe connectivity. SQLite supports local test checkout only.

**Keep hosted databases away from the test suite.** `infra/ci/pg_setup.sh` and
`make test-pg` rebuild a disposable database. The tests truncate data in
`SNAPLIST_TEST_PG`. The files under `infra/migrations/verify/` are local fixtures.

### Verify Checkout in the Stripe sandbox

1. Set `STRIPE_SECRET` to the Stripe sandbox secret key for development. Configure
   active, licensed monthly USD prices for Starter ($19) and Pro ($49) in the same
   Stripe account and mode. Put their IDs in `STRIPE_PRICE_STARTER` and `STRIPE_PRICE_PRO`.
   Run `.venv/bin/python -m apps.api.stripe_prices` for a read-only check of both
   [Stripe prices](https://docs.stripe.com/api/prices/retrieve). Checkout verifies
   the selected price again before creating a session. A restricted key needs
   permission to read prices and create Checkout sessions.
2. Set `STRIPE_CHECKOUT_SUCCESS_URL` and `STRIPE_CHECKOUT_CANCEL_URL` to the exact
   merchant-owned return URLs the client will send. The success URL can include Stripe's
   literal `{CHECKOUT_SESSION_ID}` placeholder.
3. Run `stripe listen --forward-to localhost:8000/v1/webhooks/stripe` and configure
   `STRIPE_WEBHOOK_SECRET` with its signing secret. For a deployed endpoint, use the signing
   secret for that endpoint. Subscribe to `checkout.session.completed`,
   `checkout.session.async_payment_succeeded`, `invoice.paid`,
   `customer.subscription.updated` and `customer.subscription.deleted`.
   Restart the API after changing configuration.
4. Send an authenticated `POST /v1/checkout` with `plan` set to `starter` or `pro`,
   plus the two return URLs. Clients can send an `Idempotency-Key` per purchase attempt
   and reuse it when retrying the same request. Open the returned `checkout_url` and complete
   a test payment. Verify the seller's plan with `GET /v1/usage` after webhook delivery.
   Resend the event and verify `replayed: true`. A subsequent checkout for a paid
   seller must return 409.
5. Exercise cancellation in Stripe's sandbox and verify the seller's plan returns to Free
   after `customer.subscription.deleted`. Closing or abandoning the checkout page leaves
   the seller's existing plan in place.

For production use `ENV=production`, verified Supabase auth and PostgreSQL. Configure
the live key, live prices, merchant HTTPS return URLs and the live endpoint's signing
secret separately. Repeat both read-only checks before enabling the client.

## 4. FASHN — `FASHN_API_KEY`

**Where to get it**

1. <https://fashn.ai> → create an account → API keys.
2. Confirm in the dashboard, in writing (screenshot into `docs/DEPS.md` as a note), that the plan
   is the **commercial** VTON licence — the whole reason for choosing FASHN over a research
   checkpoint is the licence, so an unverified licence is a legal blocker, not a detail.
3. Rate limits and price per render must be recorded from the dashboard, then measured for real
   in E4-T1. `$/render` in `evals/reports/cost.md` must come from an observed call, never from
   the pricing page alone.

**Unblocks:** E4-T1 (primary adapter), E4-T3 (quality gate over real renders). The on-model
feature cannot be demoed at all without it; everything else in v1 can.

## 5. Modal — `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`

**Where to get it**

```bash
pip install modal
modal token new                # browser flow; or:
modal token set --token-id $MODAL_TOKEN_ID --token-secret $MODAL_TOKEN_SECRET
modal token current            # verify
```

**Unblocks:** E5-T3 (deploying the job worker), E4-T2 (CatVTON fallback). Without Modal you can
still develop and test the job runner locally (run the same function in-process against local
Postgres) — do that first so the epic is not serialised on a token.

## 6. Attributes VLM provider — `VLM_API_KEY`

**Status: DECIDED 2026-11-04 — DeepSeek V4.1 Flash** (Bert's call). Full decision, official
rate card, terms and the OPEN legal items are in **`docs/ADR-006-attributes-vlm-provider.md`**;
the hosted-service row is in `docs/DEPS.md`. Exact config is in `.env.example`. API model id is
`deepseek-flash`, base URL `https://api.deepseek.com`.

**Run state — historical (2026-11-08).** On that date a non-empty `VLM_API_KEY` was present in
the local `.env` (its value is never printed here), 40 real attribute predictions were collected
in `evals/reports/attrs_predictions.json` (39 measured, 1 failed), and E3-T3 was measured on that
machine. The numbers recorded then, from the local golden set: category **0.9250** (≥ 0.95,
**NOT met**), colour **0.6500** (≥ 0.90, **NOT met**), pattern **0.9750** (≥ 0.85, met),
material **0.2750** (≥ 0.80, **NOT met**), dedupe false-merge **0.0000** (≤ 0.05, met). Three of
the four attribute targets are NOT met. `material` was `[]` for most catalogue photos under the
evidence-only policy in force at the time, which made ≥ 0.80 arithmetically unreachable. **Bert
ruled on 2026-11-14 that the policy be relaxed**: `attrs_adapters/base.py` now accepts a
category/structure prior (`Evidence.material_inferred`), with the inferred value pinned below
`ATTR_CONFIDENCE_FLOOR` so it is reviewable in the app but never published to a listing. The
policy change is landed and untested — the four attribute rows stay `UNMEASURED` until a retest
runs, and no number here has been adjusted in anticipation. `cost per item` is still `UNMEASURED`.

**Those four figures are a past observation, not current evidence.** The artifact was never in
the repo and cannot be: it is produced against `evals/golden/`, which is gitignored under
ADR-010. Last checked 2026-11-14, this machine had no `.env` and no
`evals/reports/attrs_predictions.json`, so `evals/reports/vision.md` here reports all four
attribute rows `UNMEASURED` — a pointer to that file is historical, not a live reference. To
re-confirm the numbers, restore `VLM_API_KEY` and run `python -m evals.tools.collect_attrs`
(40 calls); until then treat the figures above as **something to be re-measured**, never as
"E3-T3 currently measures 0.925".

**OPEN before seller photos are sent:** the DeepSeek
privacy policy puts personal-data processing and storage in the PRC and the terms are PRC-governed;
`prompts/08-legal.md` §7 needs a subprocessor table with region and §5 a data map. Those are
[COUNSEL] items owned by legal, listed in ADR-006 — not resolved here.

**Do not** invent an accuracy figure or a measured `$/item` here: the E3 numbers above are
quoted from a local measured report, not invented, and `$/item` remains `UNMEASURED`.

## 7. Blocking matrix

| credential | blocks | can be worked around locally? |
|---|---|---|
| `SUPABASE_URL` | E5-T1…T5, E6-T1, E8-T3, all curl acceptance | yes — `supabase start` |
| `SUPABASE_SERVICE_KEY` | E5-T2/T4/T5, E8-T2 | yes — local Supabase prints one |
| `SUPABASE_JWKS_URL` / `SUPABASE_JWT_SECRET` | E5-T5 auth (one or both; JWKS is the current ES256 flow, the secret the legacy HS256 flow) | yes — local Supabase |
| `SUPABASE_ANON_KEY` | E6-T1 mobile sign-in | yes — local Supabase |
| `STRIPE_SECRET` | E8-T1, E7-T5 | partly — E8-T3 does not need it |
| `STRIPE_WEBHOOK_SECRET` | E8-T2 | yes — `stripe listen` |
| `FASHN_API_KEY` | E4-T1, E4-T3, any on-model demo | **no** |
| `MODAL_TOKEN_ID/SECRET` | E5-T3 deploy, E4-T2 | partly — run the worker in-process |
| `VLM_API_KEY` | E3-T2, E3-T3 | **no** on a clean checkout (the key is still required); it **was** unblocked on this machine on 2026-11-08 (40 real provider calls ran), but as of 2026-11-14 there is no `.env` here and the collected artifact is gone — re-run `collect_attrs` to restore it |
| Apple Developer account | E6-T1 Apple sign-in, `expo export` to a device | partly — email magic link works without it |

## 7b. Local smoke run without credentials

`apps/api/tests/test_worker_cli.py` runs the real production entry point in a subprocess. The same
thing can be done by hand in a scratch directory; it needs **no Supabase, no Stripe, no
`VLM_API_KEY` and no downloaded models**, because the attribute provider is a named stub and the
segmentation stage is replaced by a deterministic mask in the test's child process.

The point is to prove the *wiring* — settings → storage → handler injection → terminal job row →
stored assets. It is **not** an accuracy run:

* `SNAPLIST_ATTRS_PROVIDER=stub` means no VLM was called;
* `provider='u2net|classical|stub'` and `model_version='stub:not-a-model'` are written into the job
  row on purpose, so anyone reading the row can see it was a fake run;
* the segmentation stage is a full-frame mask, so the resulting cutout/prettified bytes describe a
  silhouette, not a measured segmentation.

Real extraction accuracy still needs `VLM_API_KEY` and `python -m evals.tools.collect_attrs`.
Quoting the smoke run's asset sizes or job state as evidence about accuracy would be wrong.

```sh
TMP=$(mktemp -d)
SNAPLIST_ATTRS_PROVIDER=stub SNAPLIST_STORAGE_BACKEND=local \
SNAPLIST_STORAGE_DIR="$TMP/storage" \
.venv/bin/python -m apps.api.jobs.worker --database "$TMP/db.sqlite" --limit 1
```

The automated version seeds the item, the source object and the job first (see the test file),
then asserts `processed 1 job(s)`, `state=done`, `reason_code=None`, the two stub markers above, a
heartbeat, and three asset rows (`source@0`, `cutout@0`, `prettified@0`) whose
`meta.sha256` equals the digest of the bytes actually read back.

There is a second assertion that matters just as much: with `SNAPLIST_STORAGE_BACKEND=supabase`
and no Supabase credentials, the CLI prints `refusing to start: no storage backend is configured…`
and exits **2** without claiming a job. A worker that cannot store assets must not turn every job
into a failed-and-refunded row.

## 7a. Running the Postgres half of the api suite

`make test` is deliberately offline and database-free: `apps/api/tests/conftest.py` parametrizes the
`repository` fixture over `["sqlite"]` and adds `"postgres"` only when `SNAPLIST_TEST_PG` is set. So
on a default checkout **the Postgres code is never executed** — that is by design for a laptop, and
it is a trap anywhere the result is read as coverage.

To run both backends (`make test-pg` does all of this):

```sh
# 1. the driver, at the version uv.lock pins in the optional `pg` group
uv pip install --python .venv/bin/python "psycopg[binary]==3.3.8"

# 2. rebuild the scratch database from the migrations (needs psql + a running Postgres)
bash infra/ci/pg_setup.sh            # drops and recreates snaplist_pgtest

# 3. the api suite, both backends
make test-pg
```

Prerequisites, stated plainly: a reachable Postgres (`PGHOST`/`PGPORT`/`PGUSER`/`PGPASSWORD`
override the defaults `127.0.0.1:5432`, `postgres`), a `psql` client on `PATH`, and the `psycopg`
driver. `infra/ci/pg_setup.sh` is destructive on purpose — it drops the database it is about to
build, so a half-applied schema from an earlier run cannot pass as a good one.

**A skip is not a pass.** `make test-pg` finishes by reading its JUnit report and failing if no test
id ends in `[postgres]` (see `infra/ci/assert_pg_parametrization.py`). CI runs the same guard, which
is why a stopped service or a typo in the URL fails the job instead of quietly testing SQLite twice.
If you see `total=… sqlite=… postgres=0`, the database was not reached — read the error above it,
do not read the green ticks.

## 8. Reporting rules that go with this file

- A credential you were given but did not verify is `UNVERIFIED`. Say so.
- A number produced from a mocked provider is not a measurement. Log it as `UNMEASURED` and say
  which credential would have made it real.
- Do not print a secret into a handoff, a log, or a test failure message. `/readyz` reports names
  only; keep it that way.

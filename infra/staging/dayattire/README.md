# DayAttire disposable gateway proof

This is an **isolated staging precursor**, not a deployed service. It exercises the
real candidate PostgreSQL wardrobe functions through a loopback HTTP gateway with
signed, synthetic identities. It does not mount the candidate into the seller API,
create a hosted identity project, collect photos, or use production credentials.

## Run locally

With the existing project Python environment, Docker and the pinned PostgreSQL
image already cached:

    DAYATTIRE_PYTHON=/path/to/project/.venv/bin/python \
      bash infra/staging/dayattire/verify.sh

The runner refuses remote Docker endpoints and uncached images. It creates its own
networkless, portless, tmpfs-backed container, installs the existing migrations
and candidate there only, starts an ephemeral loopback HTTP listener during tests,
and removes its own container afterward. No external provider, secrets, customer
data or paid service is needed. Tests are skipped when the runner has not supplied
its disposable-container identity.

## What is verified

- Signed local test tokens are checked for algorithm, issuer, audience, role,
  expiry, subject and revocation. The subject comes only from the verified token.
- The gateway calls the candidate's narrow SQL functions under the authenticated
  role. It never accepts an owner in the request body or a local-dev user header.
- Separate synthetic owners, revision conflicts, updates, deletion, tombstones,
  profile reset, invalid requests and revoked tokens are exercised over HTTP.
- Database errors are mapped to fixed responses; request bodies and tokens are
  not logged. SQL arguments are bounded and encoded rather than interpolated as SQL.

## Not a production gateway

The issuer key and revocation set exist only in the test process. The Docker
execution transport is for the disposable harness, not an application connection
pool. The server binds only to loopback and has no public startup entry point.
This does not verify Supabase identity, real session revocation, multi-instance
operation, durable erasure, photo storage, TLS, rate limiting, audit, backups or
operational readiness. Those require a separately approved non-production
environment and review. The candidate SQL remains outside production migrations.

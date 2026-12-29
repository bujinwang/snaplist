"""SnapList API — application factory.

Scope of this build (see docs/HANDOFF-engineer.md for the honest list):

* `/health` checks process health. `/readyz` includes the billing database check.
* `/v1/items`, `/v1/jobs`, `/v1/exports`, `/v1/usage` — real, backed by a `Repository`
  (SQLite in this build, Supabase/Postgres when E5-T4/T5 land) and proof-tested for
  cross-user isolation and quota behaviour
* `POST /v1/events` — real: the analytics funnel ingest (`apps/api/routers/events.py`),
  idempotent on the client-generated `event_id`. There is no read side on purpose.
* `POST /v1/account/merge` — real: an anonymous caller (ADR-003) with a verified
  `merge-into` token re-points its rows into that account and records the merge. There is no
  silent path: the target identity must be proven by a token, not declared in a body.
* `POST /v1/checkout` validates prerequisites but creation is blocked pending subscription safety.
  `POST /v1/webhooks/stripe` verifies signed Stripe events but does not mutate plans.

    make dev            # .venv/bin/python -m uvicorn apps.api.main:app --reload --port 8000

`/health` stays dependency-free so a container probe can pass before any credential exists.
`create_app(repository=..., settings=...)` exists so the test suite can build an app around a
fresh in-memory repository and a fixed `Settings` without touching process env or module state.
"""

from __future__ import annotations

from fastapi import FastAPI, Request

from apps.api import errors
from apps.api.auth import AUTH_MODE_HEADER, resolve_auth_mode
from apps.api.billing_db import BILLING_ACTIVATION_READY, schema_ready
from apps.api.ratelimit import EventRateLimiter
from apps.api.repository import PostgresRepository, Repository, build_repository
from apps.api.routers import account as account_router
from apps.api.routers import billing as billing_router
from apps.api.routers import events as events_router
from apps.api.routers import exports as exports_router
from apps.api.routers import items as items_router
from apps.api.routers import jobs as jobs_router
from apps.api.routers import uploads as uploads_router
from apps.api.routers import usage as usage_router
from apps.api.routers import webhooks as webhooks_router
from apps.api.schemas import CONTRACT_VERSION
from apps.api.settings import Settings, get_settings
from apps.api.storage import Storage, build_storage
from apps.api.stripe_prices import live_mode

API_VERSION = "0.2.0"


def create_app(
    *,
    repository: Repository | None = None,
    settings: Settings | None = None,
    storage: Storage | None = None,
) -> FastAPI:
    resolved_settings = settings if settings is not None else get_settings()
    app = FastAPI(
        title="SnapList API",
        version=API_VERSION,
        description=(
            "photo -> listing-ready asset pack. Contract version "
            f"{CONTRACT_VERSION}. Errors always use {{\"error\":{{\"code\",\"message\"}}}}."
        ),
    )
    app.state.settings = resolved_settings
    app.state.repository = repository if repository is not None else build_repository()
    # The backend is chosen from settings so a laptop with an empty `.env` gets the
    # filesystem and a deployment with Supabase credentials gets the bucket; both satisfy
    # `Storage`, so no router knows which one it is talking to.
    app.state.storage = storage if storage is not None else build_storage(resolved_settings)

    # Per-instance in-process rate limiter for `POST /v1/events` (see apps/api/ratelimit.py and
    # docs/QA.md §10 R8). Created HERE — inside `create_app()` — so every app instance owns its
    # own bucket map. A module-global singleton would share one bucket across the whole test
    # session and break currently-green event tests; per-instance state keeps each app independent.
    app.state.event_rate_limiter = EventRateLimiter()

    errors.install_error_handlers(app)

    @app.middleware("http")
    async def _stamp_auth_mode(request: Request, call_next):  # type: ignore[no-untyped-def]
        """Tell every `/v1` client which identity mode the process is running.

        `local_dev` means "the caller self-declared its uuid and nothing was verified". A
        client, a QA person or an incident reviewer can see that from a single header instead of
        having to read this file. Configuration decides the value, so it cannot lie per request.
        """
        response = await call_next(request)
        if request.url.path.startswith("/v1"):
            response.headers[AUTH_MODE_HEADER] = resolve_auth_mode(app.state.settings).value
        return response

    @app.get("/health", tags=["ops"])
    def health() -> dict[str, str]:
        return {
            "status": "ok",
            "api_version": API_VERSION,
            "contract_version": CONTRACT_VERSION,
        }

    @app.get("/readyz", tags=["ops"])
    def readyz() -> dict[str, object]:
        """Reports which credentials are missing, which auth mode is active, and which
        repository/storage backends are in use.

        Returns credential names only. Missing credentials, invalid billing mode,
        unavailable schema, or the explicit activation hold makes `ready` false.
        The schema check inspects capabilities, not migration history.

        `repository` and `storage` are separate keys on purpose. The single `storage` key that
        used to live here reported `type(app.state.repository).__name__`, so a process running
        on SQLite with no bucket at all said `"storage": "SqliteRepository"` — a field that
        read like an answer and was not one.
        """
        missing = app.state.settings.missing()
        mode = resolve_auth_mode(app.state.settings)
        storage: Storage = app.state.storage
        settings: Settings = app.state.settings
        # Report schema capability separately from mode and activation.
        # Invalid/missing billing configuration and probe errors never
        # make the deployment look ready. No database/credential exception
        # detail is exposed through this operational response.
        production = settings.env.lower() in {"prod", "production"}
        try:
            live = live_mode(settings)
            billing_mode_ready = True
        except errors.ApiError:
            live = production
            billing_mode_ready = False
        billing_schema_ready = schema_ready(app.state.repository, live=live)
        return {
            "ready": not missing and billing_mode_ready and billing_schema_ready
            and BILLING_ACTIVATION_READY,
            "missing_credentials": missing,
            "auth_mode": mode.value,
            "unverified_identity": mode.value == "local_dev",
            "repository": type(app.state.repository).__name__,
            "storage": storage.describe(),
            "storage_configured": storage.configured,
            "migrations_applied": isinstance(app.state.repository, PostgresRepository)
            and billing_schema_ready,
            "billing_schema_ready": billing_schema_ready,
            "billing_mode_ready": billing_mode_ready,
            "billing_activation_ready": BILLING_ACTIVATION_READY,
        }

    app.include_router(items_router.router)
    app.include_router(account_router.router)
    app.include_router(uploads_router.router)
    app.include_router(jobs_router.router)
    app.include_router(exports_router.router)
    app.include_router(usage_router.router)
    app.include_router(billing_router.router)
    app.include_router(events_router.router)
    app.include_router(webhooks_router.router)
    return app


app = create_app()

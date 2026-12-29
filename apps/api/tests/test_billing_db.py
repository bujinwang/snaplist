"""Exercise the deployment command against the same disposable Postgres database as CI."""

import os

import pytest

from apps.api import billing_db

PG_URL = os.getenv("SNAPLIST_TEST_PG")


def test_command_requires_explicit_postgres_target(monkeypatch, capsys):
    monkeypatch.setenv("SNAPLIST_DB", "sqlite:///never-print-this")
    assert billing_db.main(["--apply"]) == 2
    assert "never-print-this" not in capsys.readouterr().err


@pytest.mark.skipif(not PG_URL, reason="requires PostgreSQL")
def test_incompatible_receipts_roll_back_both_migrations(monkeypatch):
    psycopg = pytest.importorskip("psycopg")
    monkeypatch.setenv("SNAPLIST_DB", PG_URL)
    with psycopg.connect(PG_URL, autocommit=True) as db:
        db.execute("alter table public.stripe_webhook_receipts rename to saved_receipts")
        try:
            db.execute("create table public.stripe_webhook_receipts (event_id text)")
            db.execute("grant update on public.profiles to authenticated")
            assert billing_db.main(["--apply"]) == 1
            assert db.execute(
                "select relrowsecurity from pg_class "
                "where oid = 'public.stripe_webhook_receipts'::regclass"
            ).fetchone() == (False,)
            assert db.execute(
                "select has_column_privilege('authenticated', 'public.profiles', 'plan', 'UPDATE')"
            ).fetchone() == (True,)
        finally:
            db.execute("revoke update on public.profiles from authenticated")
            db.execute("drop table if exists public.stripe_webhook_receipts")
            db.execute("alter table public.saved_receipts rename to stripe_webhook_receipts")


@pytest.mark.skipif(not PG_URL, reason="requires PostgreSQL")
def test_billing_migration_locks_plan_and_preserves_receipts(monkeypatch):
    psycopg = pytest.importorskip("psycopg")
    monkeypatch.setenv("SNAPLIST_DB", PG_URL)
    with psycopg.connect(PG_URL, autocommit=True) as db:
        db.execute("insert into public.stripe_webhook_receipts values ('evt_keep')")
        db.execute("grant update on public.profiles to authenticated")
        try:
            assert billing_db.main([]) == 1
            assert db.execute(
                "select has_column_privilege('authenticated', 'public.profiles', 'plan', 'UPDATE')"
            ).fetchone() == (True,)
            for _ in range(2):
                assert billing_db.main(["--apply"]) == 0
            assert billing_db.main([]) == 0
            assert db.execute(
                "select has_column_privilege('authenticated', 'public.profiles', 'plan', 'UPDATE'),"
                "has_column_privilege('authenticated', 'public.profiles', 'display_name', 'UPDATE')"
            ).fetchone() == (False, True)
            assert db.execute(
                "select event_id from public.stripe_webhook_receipts where event_id = 'evt_keep'"
            ).fetchone() == ("evt_keep",)
        finally:
            db.execute("revoke update on public.profiles from authenticated")
            db.execute("delete from public.stripe_webhook_receipts where event_id = 'evt_keep'")


def test_postgres_probe_failure_is_false_without_driver_diagnostics(monkeypatch):
    from apps.api.repository import PostgresRepository

    repository = PostgresRepository.__new__(PostgresRepository)

    def failed_query(*args, **kwargs):
        raise RuntimeError("sensitive connection diagnostics")

    monkeypatch.setattr(repository, "_query", failed_query)
    assert repository.billing_schema_ready() is False


@pytest.mark.skipif(not PG_URL, reason="requires disposable PostgreSQL")
def test_profile_rls_disabled_never_passes_schema_probe(monkeypatch):
    psycopg = pytest.importorskip("psycopg")
    monkeypatch.setenv("SNAPLIST_DB", PG_URL)
    with psycopg.connect(PG_URL, autocommit=True) as db:
        assert billing_db.main([]) == 0
        db.execute("alter table public.profiles disable row level security")
        try:
            assert billing_db.main([]) == 1
        finally:
            db.execute("alter table public.profiles enable row level security")
        assert billing_db.main([]) == 0

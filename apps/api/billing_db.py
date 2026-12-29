"""Check hosted billing prerequisites, or apply only the two billing migrations."""

import argparse
import os
import sys
from pathlib import Path

MIGRATIONS = Path(__file__).resolve().parents[2] / "infra" / "migrations"

# Probe the deployed schema without inserting a synthetic event or reading seller data.
# A receipt table without uniqueness cannot implement ON CONFLICT (event_id).
BILLING_SCHEMA_SQL = """
select 1
from pg_class r
join pg_attribute a on a.attrelid = r.oid and a.attname = 'event_id'
join pg_constraint pk on pk.conrelid = r.oid and pk.contype = 'p'
join pg_class p on p.oid = to_regclass('public.profiles')
where r.oid = to_regclass('public.stripe_webhook_receipts')
  and to_regclass('public.idempotency_keys') is not null
  and exists (select 1 from pg_attribute
              where attrelid = to_regclass('public.events') and attname = 'item_id')
  and r.relrowsecurity and p.relrowsecurity and a.atttypid = 'text'::regtype
  and not row_security_active(r.oid) and not row_security_active(p.oid)
  and pk.conkey = array[a.attnum] and not pk.condeferrable
  and has_table_privilege(r.oid, 'SELECT') and has_table_privilege(r.oid, 'INSERT')
  and has_table_privilege(p.oid, 'SELECT') and has_table_privilege(p.oid, 'INSERT')
  and has_table_privilege('service_role', r.oid, 'SELECT')
  and has_table_privilege('service_role', r.oid, 'INSERT')
  and not has_table_privilege('authenticated', r.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
  and not has_table_privilege('anon', r.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
  and exists (
      select 1 from pg_attribute
      where attrelid = p.oid and attname = 'plan'
        and not attisdropped and has_column_privilege(attrelid, attnum, 'UPDATE')
        and not has_column_privilege('authenticated', attrelid, attnum, 'UPDATE')
        and not has_column_privilege('anon', attrelid, attnum, 'UPDATE')
  )
  and exists (select 1 from pg_attribute
              where attrelid = p.oid and attname = 'paywall_variant'
                and has_column_privilege(attrelid, attnum, 'UPDATE'))
"""


# PR79 implements neither a persistent checkout reservation/session binding
# nor an authoritative subscription ordering ledger. A schema check cannot
# stand in for those controls. This intentionally has no configuration
# override; enabling payment creation or plan dispatch requires reviewed code
# and migrations that establish the missing invariant.
BILLING_ACTIVATION_READY = False
BILLING_ACTIVATION_BLOCKED = "Billing is unavailable pending subscription safety review."


def schema_ready(repository, *, live: bool) -> bool:
    """Fail closed on all probe failures without exposing driver diagnostics."""
    try:
        return repository.billing_schema_ready(live=live) is True
    except Exception:
        return False


def migration_body(filename: str) -> str:
    # These files are also standalone psql scripts. Let psycopg own the transaction
    # so a failed postcondition rolls back BOTH migrations, including privilege changes.
    script = (MIGRATIONS / filename).read_text(encoding="utf-8").strip()
    _, start, body = script.partition("begin;")
    if not start or not body.endswith("commit;") or body.count("commit;") != 1:
        raise ValueError("Unexpected billing migration transaction boundary")
    return body.removesuffix("commit;")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Apply 0005 and 0006, then verify")
    args = parser.parse_args(argv)
    url = os.environ.get("SNAPLIST_DB", "")
    if not url.startswith(("postgres://", "postgresql://")):
        print("Set SNAPLIST_DB to the target PostgreSQL URL.", file=sys.stderr)
        return 2
    try:
        import psycopg
    except ImportError:
        print("Install PostgreSQL support with uv sync --group pg.", file=sys.stderr)
        return 2

    try:
        with psycopg.connect(url, connect_timeout=10) as db:
            if not args.apply:
                db.execute("set transaction read only")
            db.execute("set local lock_timeout = '5s'")
            db.execute("set local statement_timeout = '20s'")
            # Require the existing SnapList schema. Never bootstrap a generic database.
            db.execute("select user_id, plan, paywall_variant from public.profiles limit 0")
            db.execute("select item_id from public.events limit 0")
            db.execute("select user_id, endpoint, key from public.idempotency_keys limit 0")
            if args.apply:
                db.execute(migration_body("0005_stripe_webhook_receipts.sql"))
                db.execute(migration_body("0006_profile_plan_permissions.sql"))
            if db.execute(BILLING_SCHEMA_SQL).fetchone() is None:
                db.rollback()
                print("Billing schema incomplete. No changes saved.", file=sys.stderr)
                return 1
    except (psycopg.Error, OSError, ValueError) as exc:
        # Driver diagnostics may contain the database URL or credentials.
        print(f"Billing database check failed ({type(exc).__name__}).", file=sys.stderr)
        return 1
    print("Billing schema and permissions verified.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

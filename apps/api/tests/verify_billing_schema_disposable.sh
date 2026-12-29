#!/usr/bin/env bash
# Deliberately does not invoke infra/ci/pg_setup.sh or use SNAPLIST_DB/PG*.
# Fresh pinned container, no existing DB, no published port/host mount/network.
set -euo pipefail
image='postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc'
root=$(cd -- "$(dirname -- "$0")/../../.." && pwd)
container=''
if [[ -n "${DOCKER_CONTEXT:-}" && -n "${DOCKER_HOST:-}" ]]; then
    echo "Refusing ambiguous Docker context/host" >&2; exit 1
fi
endpoint=${DOCKER_HOST:-$(docker context inspect "$(docker context show)" --format '{{.Endpoints.docker.Host}}')}
case "$endpoint" in unix:///*) ;; *) echo "Refusing non-local Docker endpoint" >&2; exit 1;; esac
[[ -S "${endpoint#unix://}" ]] || exit 1
local_docker() {
    env -u DOCKER_CONTEXT -u DOCKER_HOST -u DOCKER_TLS -u DOCKER_TLS_VERIFY \
        -u DOCKER_CERT_PATH docker --host "$endpoint" "$@"
}
cleanup() {
    local status=$?
    if [[ -n "$container" ]]; then
        local_docker rm --force "$container" >/dev/null 2>&1 || true
        if ! remaining=$(local_docker ps -aq --no-trunc --filter "id=$container") || [[ -n "$remaining" ]]; then
            echo "Disposable DB cleanup not verified" >&2; status=1
        else echo "Disposable DB removed: ${container:0:12}"; fi
    fi
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
container=$(local_docker create --rm --pull never --network none \
    --tmpfs /var/lib/postgresql:rw --env POSTGRES_USER=snaplist_fixture_admin \
    --env POSTGRES_DB=postgres --env POSTGRES_HOST_AUTH_METHOD=trust \
    "$image" postgres -c "listen_addresses=")
[[ "$(local_docker inspect --format '{{.HostConfig.NetworkMode}}' "$container")" == 'none' ]] || exit 1
[[ "$(local_docker inspect --format '{{len .HostConfig.PortBindings}}' "$container")" == '0' ]] || exit 1
[[ "$(local_docker inspect --format '{{len .HostConfig.Binds}}' "$container")" == '0' ]] || exit 1
local_docker start "$container" >/dev/null
sql() {
    local_docker exec -i "$container" psql -X --no-password -v ON_ERROR_STOP=1 \
        -h /var/run/postgresql -p 5432 -d postgres -U snaplist_fixture_admin "$@"
}
for _ in $(seq 1 60); do
    if local_docker logs "$container" 2>&1 | grep -F 'PostgreSQL init process complete;' >/dev/null \
       && sql -Atc 'SELECT 1' >/dev/null 2>&1; then break; fi
    sleep 1
done
[[ "$(sql -Atc 'SHOW listen_addresses')" == '' ]] || exit 1
sql -Atc 'SELECT version()'
# No DB drop/create commands. Apply existing migrations only to brand-new
# fixture DB over its private Unix socket. No synthetic seller rows needed.
sql -f - < "$root/infra/migrations/verify/local_supabase_shim.sql" >/dev/null
for migration in 0001_init.sql 0002_events.sql 0003_events_item_id.sql 0004_repository_parity.sql \
    0005_stripe_webhook_receipts.sql 0006_profile_plan_permissions.sql; do
    sql -f - < "$root/infra/migrations/$migration" >/dev/null
done
probe() {
    (cd "$root"; python3 -c 'from apps.api.billing_db import BILLING_SCHEMA_SQL; print(BILLING_SCHEMA_SQL + ";")') | sql -At -f -
}
[[ "$(probe)" == '1' ]] || { echo "Baseline billing schema probe failed" >&2; exit 1; }
echo "PASS: full base-schema probe on fresh 0001–0006"
sql -c 'alter table public.profiles disable row level security' >/dev/null
[[ -z "$(probe)" ]] || { echo "Profiles without RLS passed unexpectedly" >&2; exit 1; }
echo "PASS: profile RLS disabled -> readiness query returns no row"
sql -c 'alter table public.profiles enable row level security' >/dev/null
[[ "$(probe)" == '1' ]] || exit 1
echo "PASS: profile RLS restored -> readiness query returns one row"

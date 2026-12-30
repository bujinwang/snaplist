#!/usr/bin/env bash
# Candidate proof only: pinned pre-existing image, no ambient postgres or project.
# Fresh tmpfs container, disabled network/ports/host mounts; no pulls.
set -euo pipefail
image='postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc'
candidate=$(cd -- "$(dirname -- "$0")" && pwd)
root=$(cd -- "$candidate/../../.." && pwd)
container=''
race_dir=''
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
local_docker image inspect "$image" >/dev/null || { echo "Pinned image not cached; not pulling" >&2; exit 1; }
cleanup() {
    local status=$?
    if [[ -n "$container" ]]; then
        local_docker rm --force "$container" >/dev/null 2>&1 || true
        if ! remaining=$(local_docker ps -aq --no-trunc --filter "id=$container") || [[ -n "$remaining" ]]; then
            echo "Disposable DB cleanup not verified" >&2; status=1
        else echo "Disposable DB removed: ${container:0:12}"; fi
    fi
    if [[ -n "$race_dir" ]]; then rm -rf -- "$race_dir"; fi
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
echo "Applying existing v1 migrations only in fresh disposable fixture;"
sql -f - < "$root/infra/migrations/verify/local_supabase_shim.sql" >/dev/null
for migration in 0001_init.sql 0002_events.sql 0003_events_item_id.sql 0004_repository_parity.sql \
    0005_stripe_webhook_receipts.sql 0006_profile_plan_permissions.sql; do
    sql -f - < "$root/infra/migrations/$migration" >/dev/null
done
echo "Applying unmounted personal wardrobe candidate only in disposable fixture"
sql -f - < "$candidate/schema.sql"
sql -f - < "$candidate/verify.sql"

# Two fresh independent PG sessions submit the same revision for one synthetic
# owner. The first successful transaction must lock the owner's aggregate; the
# other must fail with the reviewed conflict, not create a second item.
race_dir=$(mktemp -d "${TMPDIR:-/tmp}/snaplist-wardrobe-race.XXXXXXXX")
race_query=$(cat <<'SQL'
begin;
set local role authenticated;
set local request.jwt.claim.sub = '33333333-3333-4333-8333-333333333333';
select wardrobe_candidate.write_item('create',null,
  '{"name":"Synthetic concurrent top","category":"top","color":"blue","warmth":1,"styles":[],"occasions":[],"available":true}',0,null);
select pg_sleep(0.35);
commit;
SQL
)
sql -Atc "$race_query" > "$race_dir/first" 2>&1 &
first=$!
sql -Atc "$race_query" > "$race_dir/second" 2>&1 &
second=$!
first_status=0; wait "$first" || first_status=$?
second_status=0; wait "$second" || second_status=$?
if [[ "$first_status" == '0' && "$second_status" != '0' ]]; then
    grep -F 'revision_conflict' "$race_dir/second" >/dev/null
elif [[ "$second_status" == '0' && "$first_status" != '0' ]]; then
    grep -F 'revision_conflict' "$race_dir/first" >/dev/null
else
    cat "$race_dir/first" "$race_dir/second" >&2
    echo "Expected exactly one committed concurrent create" >&2; exit 1
fi
sql -f - <<'SQL'
begin;
set local role authenticated;
set local request.jwt.claim.sub = '33333333-3333-4333-8333-333333333333';
do $$
declare snapshot jsonb := wardrobe_candidate.export_owner();
begin
  if snapshot->>'wardrobeRevision' <> '1' or jsonb_array_length(snapshot->'items') <> 1
     or snapshot#>>'{items,0,revision}' <> '1' or jsonb_array_length(snapshot->'tombstones') <> 0
  then raise exception 'unexpected concurrent snapshot'; end if;
end $$;
rollback;
SQL
echo "PASS: concurrent same-revision writes commit exactly one owned record"

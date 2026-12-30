#!/usr/bin/env bash
# Fresh, networkless, cached-only Postgres; no production settings or host mounts.
set -euo pipefail
root=$(cd -- "$(dirname -- "$0")/../../.." && pwd)
image='postgres@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc'
python=${DAYATTIRE_PYTHON:-"$root/.venv/bin/python"}
[[ -x "$python" ]] || { echo "Set DAYATTIRE_PYTHON to the existing project Python" >&2; exit 1; }
if [[ -n "${DOCKER_CONTEXT:-}" && -n "${DOCKER_HOST:-}" ]]; then exit 1; fi
endpoint=${DOCKER_HOST:-$(docker context inspect "$(docker context show)" --format '{{.Endpoints.docker.Host}}')}
case "$endpoint" in unix:///*) ;; *) echo "Local Docker socket required" >&2; exit 1;; esac
[[ -S "${endpoint#unix://}" ]] || exit 1
docker_local() {
  env -u DOCKER_CONTEXT -u DOCKER_HOST -u DOCKER_TLS -u DOCKER_TLS_VERIFY \
      -u DOCKER_CERT_PATH docker --host "$endpoint" "$@"
}
docker_local image inspect "$image" >/dev/null || { echo "Pinned image not cached; refusing to pull" >&2; exit 1; }
nonce=$("$python" -c 'import secrets; print(secrets.token_hex(16))')
container=''
cleanup() {
  status=$?
  if [[ -n "$container" ]]; then
    docker_local rm --force "$container" >/dev/null 2>&1 || true
    if [[ -n "$(docker_local ps -aq --no-trunc --filter "id=$container")" ]]; then
      echo "Disposable container cleanup failed" >&2; status=1
    fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
container=$(docker_local create --rm --pull never --network none \
  --label "dayattire.disposable=$nonce" --tmpfs /var/lib/postgresql:rw \
  --env POSTGRES_USER=snaplist_fixture_admin --env POSTGRES_DB=postgres \
  --env POSTGRES_HOST_AUTH_METHOD=trust "$image" postgres -c "listen_addresses=")
[[ "$(docker_local inspect --format '{{.HostConfig.NetworkMode}}' "$container")" == none ]]
[[ "$(docker_local inspect --format '{{len .HostConfig.PortBindings}}' "$container")" == 0 ]]
[[ "$(docker_local inspect --format '{{len .HostConfig.Binds}}' "$container")" == 0 ]]
docker_local start "$container" >/dev/null
sql() {
  docker_local exec -i "$container" psql -X --no-password -v ON_ERROR_STOP=1 \
    -h /var/run/postgresql -U snaplist_fixture_admin -d postgres "$@"
}
for _ in $(seq 1 60); do
  if docker_local logs "$container" 2>&1 | grep -F 'PostgreSQL init process complete;' >/dev/null \
     && sql -Atc 'SELECT 1' >/dev/null 2>&1; then break; fi
  sleep 1
done
[[ "$(sql -Atc 'SHOW listen_addresses')" == '' ]]
sql -f - < "$root/infra/migrations/verify/local_supabase_shim.sql" >/dev/null
for migration in 0001_init.sql 0002_events.sql 0003_events_item_id.sql 0004_repository_parity.sql \
    0005_stripe_webhook_receipts.sql 0006_profile_plan_permissions.sql; do
  sql -f - < "$root/infra/migrations/$migration" >/dev/null
done
sql -f - < "$root/infra/candidates/personal_wardrobe/schema.sql" >/dev/null
cd "$root"
DAYATTIRE_DISPOSABLE_CONTAINER="$container" DAYATTIRE_DISPOSABLE_NONCE="$nonce" \
DAYATTIRE_DOCKER_ENDPOINT="$endpoint" PYTHONPATH="$root" \
  "$python" -m pytest --confcutdir=infra/staging/dayattire \
  infra/staging/dayattire/test_gateway.py -o addopts='' -q

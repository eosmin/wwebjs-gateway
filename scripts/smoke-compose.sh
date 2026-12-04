#!/usr/bin/env bash
# Brings up both compose stacks with an image that is already built, waits until every service is
# healthy, probes the gateway and stops it. CI runs this after it builds the image; on a laptop:
#
#   docker build -t wwebjs-gateway:local . && scripts/smoke-compose.sh wwebjs-gateway:local
#
# The stacks run under project names of their own, <prefix>-smoke-dev and <prefix>-smoke-prod, and are
# removed at the end, volumes included, so the stacks of `docker compose up` and of production are
# never touched; a project that already has containers stops the run. Other ports: API_PORT,
# POSTGRES_PORT, REDIS_PORT. Another prefix (two runs at once need one each): COMPOSE_SMOKE_PREFIX.
set -euo pipefail

image=${1:?usage: scripts/smoke-compose.sh <image>}
cd "$(dirname "$0")/.."

# The infix is fixed: no prefix can name the project of a real stack
prefix=${COMPOSE_SMOKE_PREFIX:-wwebjs-gw}-smoke
export API_PORT=${API_PORT:-3000}
export POSTGRES_PORT=${POSTGRES_PORT:-15432}
export REDIS_PORT=${REDIS_PORT:-16379}
# Required by the production file, and unused here: nothing is built
export APT_CACHE_BUST=smoke
# Compose lets a variable of the shell win over the env file: the stacks get what is written below
unset PUBLIC_BASE_URL ADMIN_API_KEY METRICS_TOKEN POSTGRES_PASSWORD REDIS_PASSWORD REDIS_MAXMEMORY \
  DATA_MIN_FREE_MB
env_file=.env.production.local

# This script writes that file and removes it: one that is already there holds somebody's secrets. It is
# taken at once and without overwriting, so it is ours from here on
if ! (umask 077 && set -C && : >"$env_file") 2>/dev/null; then
  echo "$env_file already exists: run this in a checkout without it" >&2
  exit 1
fi
metrics_token=$(openssl rand -hex 24)
cat deploy/prod.env.example >>"$env_file"
# The last line of a name wins: the empty required values of the example are filled here
cat >>"$env_file" <<EOF
PUBLIC_BASE_URL=https://gateway.example.com
ADMIN_API_KEY=$(openssl rand -hex 24)
METRICS_TOKEN=$metrics_token
POSTGRES_PASSWORD=$(openssl rand -hex 24)
REDIS_PASSWORD=$(openssl rand -hex 24)
REDIS_MAXMEMORY=256mb
EOF

dev=(docker compose -p "$prefix-dev" -f docker-compose.yml)
prod=(docker compose -p "$prefix-prod" --env-file "$env_file" -f docker-compose.prod.yml)

# The end of this script removes volumes: a project that is already there is not ours
if ! existing=$("${dev[@]}" ps --all --quiet && "${prod[@]}" ps --all --quiet) || [ -n "$existing" ]; then
  echo "$prefix-dev or $prefix-prod already has containers (or Docker cannot say): nothing was touched" >&2
  rm -f "$env_file"
  exit 1
fi

cleanup() {
  status=$?
  if [ "$status" != 0 ]; then
    "${dev[@]}" logs --tail 100 >&2 || true
    "${prod[@]}" logs --tail 100 >&2 || true
  fi
  "${dev[@]}" down --volumes --timeout 40 >/dev/null 2>&1 || true
  "${prod[@]}" down --volumes --timeout 60 >/dev/null 2>&1 || true
  rm -f "$env_file"
  docker image rm "$prefix-dev-api" "$prefix-prod-api" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

# Compose names the image of a service it builds <project>-<service>
docker tag "$image" "$prefix-dev-api"
docker tag "$image" "$prefix-prod-api"

# A stop that reaches the gateway ends with 0; the SIGKILL of the grace period ends with 137
stopped_cleanly() {
  local container code
  container=$("$@" ps --all --quiet api)
  "$@" stop api
  code=$(docker inspect --format '{{.State.ExitCode}}' "$container")
  if [ "$code" != 0 ]; then
    echo "the gateway exited with $code" >&2
    return 1
  fi
}

echo '--- development stack'
"${dev[@]}" up --detach --no-build --wait --wait-timeout 180
METRICS_TOKEN=$(sed -n 's/^METRICS_TOKEN=//p' .env.example) \
  node scripts/smoke-http.ts "http://127.0.0.1:$API_PORT" --docs=on
stopped_cleanly "${dev[@]}"
"${dev[@]}" down --volumes --timeout 40

echo '--- production stack'
"${prod[@]}" up --detach --no-build --wait --wait-timeout 180
METRICS_TOKEN=$metrics_token node scripts/smoke-http.ts "http://127.0.0.1:$API_PORT" --docs=off

# Asked of the running Redis, not of the file
redis_setting() { "${prod[@]}" exec -T redis redis-cli config get "$1" | tail -n 1; }
test "$(redis_setting maxmemory)" = 268435456
test "$(redis_setting maxmemory-policy)" = noeviction
test "$(redis_setting appendonly)" = yes

# Without the password Redis answers nothing
refusal=$("${prod[@]}" exec -T -e REDISCLI_AUTH= redis redis-cli ping 2>&1 || true)
if ! grep -q NOAUTH <<<"$refusal"; then
  echo "Redis answered without a password: $refusal" >&2
  exit 1
fi

# PostgreSQL and Redis have no way out: their network has no route beyond itself
routes=$("${prod[@]}" exec -T redis ip route)
if grep -q '^default' <<<"$routes"; then
  echo 'Redis has a route out' >&2
  exit 1
fi

stopped_cleanly "${prod[@]}"

echo 'both stacks came up healthy and stopped cleanly'

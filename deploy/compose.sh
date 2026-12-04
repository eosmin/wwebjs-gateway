#!/usr/bin/env bash
# docker compose on the production stack, with what every command on docker-compose.prod.yml needs:
#
#   deploy/compose.sh up -d --build --wait
#   deploy/compose.sh logs -f api
set -euo pipefail

cd "$(dirname "$0")/.."
env_file=.env.production.local
if [ ! -f "$env_file" ]; then
  echo "there is no $env_file: copy deploy/prod.env.example to it (docs/deploy-vps.md)" >&2
  exit 1
fi

# The file is the source of truth: Compose would let a variable of the shell win over it, and one of
# the shell would move the stack to another project, with other volumes
unset PUBLIC_BASE_URL ADMIN_API_KEY METRICS_TOKEN POSTGRES_PASSWORD REDIS_PASSWORD REDIS_MAXMEMORY \
  API_PORT DATA_MIN_FREE_MB COMPOSE_PROJECT_NAME GATEWAY_EDGE_BRIDGE GATEWAY_BACKEND_BRIDGE
# API_PORT and DATA_MIN_FREE_MB are read from the file. Another project than the one the file names is
# asked for on purpose (the drill of CI does)
project=()
if [ -n "${GATEWAY_COMPOSE_PROJECT:-}" ]; then project=(-p "$GATEWAY_COMPOSE_PROJECT"); fi

# A build takes the Debian packages of this week, Chromium among them (ADR 0028)
APT_CACHE_BUST=${APT_CACHE_BUST:-$(date -u +%G-W%V)}
export APT_CACHE_BUST

exec docker compose ${project[@]+"${project[@]}"} --env-file "$env_file" -f docker-compose.prod.yml "$@"

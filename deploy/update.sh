#!/usr/bin/env bash
# Deploy the latest code: pull from GitHub, rebuild (or download prebuilt images), restart, wait until healthy.
#   bash deploy/update.sh
# If .env.prod sets BAN_SERVER_IMAGE / BAN_CADDY_IMAGE, prebuilt images are downloaded instead of built here.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
ENV_FILE="${ENV_FILE:-$ROOT/.env.prod}"
# shellcheck source=/dev/null
set -a; . "$ENV_FILE"; set +a
COMPOSE=(docker compose -f docker-compose.prod.yml --env-file "$ENV_FILE")

[ "${SKIP_GIT:-0}" = "1" ] || git pull --ff-only

if [ -n "${BAN_SERVER_IMAGE:-}" ]; then
  "${COMPOSE[@]}" pull
  "${COMPOSE[@]}" up -d --no-build --remove-orphans
else
  "${COMPOSE[@]}" up -d --build --remove-orphans
fi

echo "==> Waiting for the server to report healthy"
for _ in $(seq 1 90); do
  status="$(docker inspect -f '{{.State.Health.Status}}' ban-server-1 2>/dev/null || echo starting)"
  if [ "$status" = "healthy" ]; then echo "healthy"; docker image prune -f >/dev/null; exit 0; fi
  sleep 2
done
echo "The server did not become healthy. Logs:" >&2
"${COMPOSE[@]}" logs --tail=80 server >&2
exit 1

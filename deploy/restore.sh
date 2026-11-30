#!/usr/bin/env bash
# Restore a backup made by backup.sh into the running stack. REPLACES the current database.
#   bash deploy/restore.sh /var/backups/ban/ban-20261130-031700.sql.gz        (asks to confirm)
#   bash deploy/restore.sh <file> --yes                                       (no question)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FILE="${1:-}"
[ -n "$FILE" ] && [ -f "$FILE" ] || { echo "Usage: bash deploy/restore.sh <backup.sql.gz> [--yes]" >&2; exit 1; }
ENV_FILE="${ENV_FILE:-$ROOT/.env.prod}"
# shellcheck source=/dev/null
set -a; . "$ENV_FILE"; set +a
COMPOSE=(docker compose -f "$ROOT/docker-compose.prod.yml" --env-file "$ENV_FILE")
PGUSER_="${POSTGRES_USER:-chat}"
PGDB_="${POSTGRES_DB:-chat}"

gzip -t "$FILE"
if [ "${2:-}" != "--yes" ]; then
  read -r -p "This DELETES the current '$PGDB_' database and loads $FILE. Type RESTORE to continue: " answer
  [ "$answer" = "RESTORE" ] || { echo "Cancelled."; exit 1; }
fi

echo "==> Stopping the app (the database keeps running)"
"${COMPOSE[@]}" stop server caddy
"${COMPOSE[@]}" up -d postgres

echo "==> Replacing the database"
"${COMPOSE[@]}" exec -T postgres psql -U "$PGUSER_" -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS \"$PGDB_\" WITH (FORCE)" -c "CREATE DATABASE \"$PGDB_\""
gunzip -c "$FILE" | "${COMPOSE[@]}" exec -T postgres psql -U "$PGUSER_" -d "$PGDB_" -v ON_ERROR_STOP=1 -q -o /dev/null

echo "==> Starting the app again"
"${COMPOSE[@]}" up -d
echo "restore finished"

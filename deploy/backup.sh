#!/usr/bin/env bash
# Nightly database backup. Dumps Postgres, compresses it, checks the file, optionally copies it
# OFF the server (an rclone remote), and deletes old local copies.
#   bash deploy/backup.sh
# Settings (all optional): BACKUP_DIR (default /var/backups/ban), KEEP_DAYS (default 14),
# BACKUP_REMOTE (an rclone destination such as  b2crypt:ban-backups), ENV_FILE.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT/.env.prod}"
# shellcheck source=/dev/null
set -a; . "$ENV_FILE"; set +a
COMPOSE=(docker compose -f "$ROOT/docker-compose.prod.yml" --env-file "$ENV_FILE")
BACKUP_DIR="${BACKUP_DIR:-/var/backups/ban}"
KEEP_DAYS="${KEEP_DAYS:-14}"

mkdir -p "$BACKUP_DIR"
stamp="$(date -u +%Y%m%d-%H%M%S)"
out="$BACKUP_DIR/ban-$stamp.sql.gz"
tmp="$out.part"
trap 'rm -f "$tmp"' EXIT

# pipefail: if pg_dump fails, the whole script fails (and the half-written file is removed).
"${COMPOSE[@]}" exec -T postgres pg_dump -U "${POSTGRES_USER:-chat}" -d "${POSTGRES_DB:-chat}" --no-owner \
  | gzip -9 > "$tmp"

gzip -t "$tmp"                                   # is it a valid gzip file?
size="$(stat -c %s "$tmp")"
if [ "$size" -lt 1000 ]; then echo "backup is suspiciously small ($size bytes), refusing to keep it" >&2; exit 1; fi
mv "$tmp" "$out"
echo "backup written: $out ($size bytes)"

if [ -n "${BACKUP_REMOTE:-}" ]; then
  if command -v rclone >/dev/null 2>&1; then
    rclone copy "$out" "$BACKUP_REMOTE" && echo "copied off-site to $BACKUP_REMOTE"
  else
    echo "BACKUP_REMOTE is set but rclone is not installed: the backup is NOT off-site" >&2
    exit 1
  fi
fi

find "$BACKUP_DIR" -name 'ban-*.sql.gz' -mtime +"$KEEP_DAYS" -delete

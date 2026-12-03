#!/usr/bin/env bash
# Ad-hoc SQLite backup for FLOPS (any host with DB_PATH). Production now uses
# /usr/local/bin/flops-backup on the VPS (deploy/vps/flops-backup.sh, nightly timer).
# Usage on Render Shell / cron:
#   DB_PATH=/var/data/nutrition.db BACKUP_DIR=/var/data/backups bash scripts/backup-sqlite.sh
# Then copy $BACKUP_DIR off-box (R2, scp, private GitHub release, etc.).

set -euo pipefail

DB_PATH="${DB_PATH:-./nutrition.db}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$BACKUP_DIR"

if [[ ! -f "$DB_PATH" ]]; then
  echo "No database at $DB_PATH — nothing to back up." >&2
  exit 1
fi

# Online-safe copy via sqlite3 if available; otherwise cp.
# The server runs the database in WAL mode, so recent writes can still be in
# "$DB_PATH-wal" rather than the .db file. `.backup` handles that. The cp
# fallback copies the -wal file too, and is only consistent while the app is
# stopped.
DEST="$BACKUP_DIR/nutrition-$STAMP.db"
if command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 "$DB_PATH" ".backup '$DEST'"
else
  echo "sqlite3 not found: copying the files directly (stop the app first for a consistent copy)." >&2
  cp "$DB_PATH" "$DEST"
  if [[ -f "$DB_PATH-wal" ]]; then cp "$DB_PATH-wal" "$DEST-wal"; fi
fi

# Keep last 14 backups locally on the disk.
ls -1t "$BACKUP_DIR"/nutrition-*.db 2>/dev/null | tail -n +15 | while read -r old; do rm -f "$old" "$old-wal"; done || true

echo "Wrote $DEST"

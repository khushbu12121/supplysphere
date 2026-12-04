#!/usr/bin/env bash
# Logical backup of the SupplySphere database (custom format, compressed).
# Usage: ./infra/scripts/backup.sh [backup-dir]     Keeps the newest 14 backups.
set -euo pipefail
DIR="${1:-./backups}"
mkdir -p "$DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$DIR/supplysphere-$STAMP.dump"
docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --no-owner' > "$FILE"
# Verify the archive is readable before trusting it.
docker compose exec -T postgres pg_restore --list < "$FILE" > /dev/null
sha256sum "$FILE" > "$FILE.sha256"
ls -1t "$DIR"/supplysphere-*.dump | tail -n +15 | xargs -r rm -f
echo "backup ok: $FILE ($(du -h "$FILE" | cut -f1))"

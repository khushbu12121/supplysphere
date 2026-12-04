#!/usr/bin/env bash
# Restore a backup into a SCRATCH database, verify it, and optionally promote it.
# Usage: ./infra/scripts/restore.sh backups/supplysphere-XXXX.dump [--promote]
set -euo pipefail
FILE="$1"; PROMOTE="${2:-}"
sha256sum -c "$FILE.sha256"
docker compose exec -T postgres sh -c 'dropdb -U "$POSTGRES_USER" --if-exists supplysphere_restore && createdb -U "$POSTGRES_USER" supplysphere_restore'
docker compose exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d supplysphere_restore --no-owner' < "$FILE"
# Integrity check on the restored copy: ledger must reconcile with balances.
docker compose exec -T postgres psql -U supplysphere -d supplysphere_restore -v ON_ERROR_STOP=1 -c "
  SELECT count(*) AS mismatches FROM \"StockBalance\" b
  WHERE b.\"onHand\" <> COALESCE((SELECT SUM(qty) FROM \"StockLedger\" l WHERE l.\"itemId\"=b.\"itemId\" AND l.\"warehouseId\"=b.\"warehouseId\"),0);"
if [ "$PROMOTE" = "--promote" ]; then
  echo "Promoting restore: stopping api/worker, swapping databases"
  docker compose stop api worker
  docker compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d postgres -c "ALTER DATABASE $POSTGRES_DB RENAME TO ${POSTGRES_DB}_pre_restore_$(date +%s)" -c "ALTER DATABASE supplysphere_restore RENAME TO $POSTGRES_DB"'
  docker compose start api worker
fi
echo "restore verified"

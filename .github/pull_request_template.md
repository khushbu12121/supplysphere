## What & why

## Domain impact
- [ ] Touches stock ledger / reservations (`lib/stock.ts`, inventory, production) — needs **inventory-ledger** review
- [ ] Adds or changes a migration — follows docs/GOVERNANCE.md#migration-sequencing
- [ ] Changes an API contract — `node scripts/gen-api-docs.mjs` run and committed

## Evidence
- [ ] Tests added/updated (success, invalid input, authorization, failure path)
- [ ] `npm test` (api, web) and `pytest` pass locally
- [ ] Reconciliation still clean after the change (`GET /api/v1/inventory/reconcile`)

## Rollback plan

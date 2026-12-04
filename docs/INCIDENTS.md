# Incident simulations & runbooks (Assessment 15)

Every scenario below is **reproduced by an automated test** (`apps/api/tests/planning-ops.test.ts › Assessment 15`, `procurement.test.ts`, `production.test.ts`) and **surfaced live** in the Operations console (`/operations`, API `GET /api/v1/ops/incidents`). Each section follows: reproduce → detect → root cause → fix → regression test → prevention.

General investigation toolkit:
* `X-Request-Id` of the failing call → grep API logs (`docker compose logs api | grep <id>`) and the audit row with the same `requestId` (`GET /api/v1/audit`).
* `GET /api/v1/inventory/reconcile` — balance vs Σ ledger vs Σ lots for every item/warehouse.
* `GET /api/v1/inventory/ledger?itemId=…` and `GET /api/v1/inventory/lots/:id/trace`.
* `GET /metrics` — business counters (`reservation_rejected`, `duplicate_receipt_blocked`, `job_failed:*`, `qc_*`).

---

## 1. Stock mismatch
**Reproduce:** an out-of-band SQL "hotfix" bumps a balance without a ledger entry:
```sql
UPDATE "StockBalance" SET "onHand" = "onHand" + 7 WHERE "itemId" = '<RM-PAINT-PWD>' AND "warehouseId" = '<WH-PUNE>';
```
**Detect:** Operations › *Stock mismatch* turns HIGH with evidence `{sku: RM-PAINT-PWD, ledgerDrift: 7, lotDrift: 7}`; Inventory › Reconciliation shows the row in red. Any attempt to issue more than the lots hold fails with `409 STOCK_MISMATCH` and rolls back — the corruption cannot spread into production.
**Root cause:** balance written outside the inventory engine (the only sanctioned writer is `lib/stock.ts`).
**Fix:** revert the change, or if physical stock really exists, post an **adjustment** (reason `FOUND`/`CYCLE_COUNT`), which creates the lot and ledger entry. Re-run reconciliation → `allOk: true`.
**Regression test:** `STOCK MISMATCH: an out-of-band DB edit is detected by reconciliation and blocks unsafe issues`.
**Prevention:** app DB role should have no direct `UPDATE` on `StockBalance` for humans (use a read-only role for support); ledger is append-only by trigger; hourly synthetic check alerting on `STOCK_MISMATCH > 0`; ledger/stock changes require `@supplysphere/inventory-ledger` review (CODEOWNERS).

## 2. Failed work order
**Reproduce (seeded):** `WO-…` for FG-PUMP-1HP — 4 of 10 made, then *"Winding machine WC-PUMP tripped (motor overheating)"*.
**Detect:** Operations › *Failed work order* (MEDIUM) with reason and produced/planned; dashboard flow board shows "1 failed"; `DowntimeEvent` for WC-PUMP appears in Reports › Downtime Pareto.
**Root cause analysis:** correlate failure time with downtime events for the work center; check consumption rows for the batch already produced (`/batches/:id/trace`) to confirm materials used are accounted for.
**Fix:** `POST /work-orders/:id/fail` already released the unconsumed reservation (no stock is stranded). Use **Re-plan remaining** (`POST /work-orders/:id/recover`) → new PLANNED order for the 6 remaining units with priority raised by one.
**Regression test:** `failed work orders release reservations and can be recovered for the remaining qty`.
**Prevention:** *Stale reservations* detector flags orders holding material > 3 days; maintenance actions are logged as downtime for MTBF/MTTR tracking.

## 3. Incorrect BOM
**Reproduce:** a unit typed wrong — frame BOM line `3200 G` aluminium tube saved as `3200 KG` (by SQL or import).
**Detect:** BOM validation runs on create, on activation, and continuously in the incident console: `COST_ROLLUP_ANOMALY` — rolled-up material cost ≈ ₹9.9 lakh against a ₹1,600 standard cost. Reservation against it fails with `INSUFFICIENT_MATERIAL` (requires 3,296 KG per frame), so nothing is consumed.
**Root cause:** unit/quantity entry error.
**Fix:** create a corrected **new version** (versions are immutable once used), activate it (previous one is obsoleted atomically), re-plan open work orders on the new version.
**Regression tests:** `flags an incorrect BOM quantity via cost roll-up`, `INCORRECT BOM: a unit error slipped in by SQL is flagged by the incident console`; validation also rejects self-references, circular BOMs, unknown/unconvertible units, finished goods as components.
**Prevention:** BOM changes need planner review; the one-ACTIVE-version partial unique index prevents ambiguous recipes.

## 4. Supplier delay
**Reproduce (seeded):** Sahyadri Motors PO acknowledged with a promised date 5 days after the expected date; a CellNova PO is partially received and late.
**Detect:** Operations › *Supplier delay* lists overdue POs with `daysLate`; purchase-order list shows expected dates in red; supplier scorecard (Reports) drops on-time % and grade; MRP marks dependent planned orders `past_due` (expedite).
**Fix:** expedite with the supplier (portal acknowledgement captures the new promise), split/redirect demand to an alternative supplier, re-run MRP (open PO quantities are planned at the *promised* date).
**Regression tests:** `FAILED WORK ORDER and SUPPLIER DELAY are surfaced with evidence`, Python `test_supplier_performance_scorecard`.
**Prevention:** supplier grade feeds sourcing decisions; lead times in item master are reviewed against the actual average lead time from analytics.

## 5. Duplicate goods receipt
**Reproduce:** warehouse operator double-submits, network retry, or supplier re-sends the same ASN.
**Detect & prevent (by design):** three layers — `Idempotency-Key` replay (same response, no second posting), DB unique `(poId, deliveryNote)` → `409 DUPLICATE_RECEIPT`, and the per-PO row lock serialising concurrent receipts; over-receipt beyond ordered quantity → `422 OVER_RECEIPT`. Blocked attempts increment `duplicate_receipt_blocked` (shown on the console).
**If a duplicate was booked historically** (e.g. different delivery note typed): find both GRNs via `GET /goods-receipts?q=`, confirm physical count, post a negative adjustment with reason `CORRECTION` referencing the GRN; never delete ledger rows.
**Regression tests:** `prevents duplicate goods receipts…`, `replays the original response for a retried Idempotency-Key`, `concurrent duplicate submissions create exactly one receipt` (5 parallel → 1 created, 4 × 409), `EDI … duplicate ASN blocked`.

## 6. Production queue backlog
**Reproduce:** three overdue 200-unit pump orders on WC-PUMP (test fixture).
**Detect:** Operations › *Production queue backlog* (MEDIUM) and the queue table: WC-PUMP `BACKLOG`, days of backlog > 5, overdue count. Planning › Capacity shows utilisation > 100% and late projected finishes.
**Fix:** re-sequence by priority, move orders to an alternate work center, add a shift (raise `hoursPerDay`), or split orders; re-run capacity to confirm.
**Regression test:** `PRODUCTION BACKLOG: overloading a work center raises a backlog incident`; Python `test_capacity_flags_overload_and_late_orders`.

## Failed background jobs (supplier transmission)
**Reproduce:** CellNova's endpoint is `mock://flaky` → every attempt times out.
**Detect:** job `FAILED` with `lastError: Simulated upstream timeout…`; Operations › *Failed supplier transmissions*; `job_failed:supplier.sendPO` metric.
**Fix:** once the supplier endpoint is fixed, an admin retries the job (`POST /ops/jobs/:id/retry`) — safe because the supplier API dedupes on the idempotency key.
**Regression test:** `FLAKY SUPPLIER API: exhausted retries mark the job FAILED; controlled retry recovers`.

## Capstone: competing production orders
Not an incident but the core failure mode the system must prevent. `production.test.ts › CAPSTONE` fires 6 concurrent reservations for 10 battery packs each (402 cells) against exactly 1,000 free cells: **2 succeed, 4 get `409 INSUFFICIENT_MATERIAL`**, reserved = 804, free = 196, losers keep no partial reservations, ledger Σ = balance. See ARCHITECTURE.md §4 for the mechanism.

## Live-review drill (evaluator-introduced failure)
1. Reproduce with the request/fixture above; capture `X-Request-Id`.
2. Inspect logs (`docker compose logs api --since 10m | grep <id>`), audit trail, reconciliation, ledger.
3. Identify root cause; fix in code or data via sanctioned paths (adjustment, new BOM version, job retry).
4. Add a regression test next to the ones listed here; `npm test` must pass.
5. Note prevention (constraint, detector, alert, review rule) in this file.

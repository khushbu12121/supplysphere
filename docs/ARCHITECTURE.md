# SupplySphere architecture

## 1. System context and service boundaries

```mermaid
flowchart LR
  subgraph Users
    P[Procurement / Finance]
    W[Warehouse operator]
    PL[Production planner]
    Q[Quality inspector]
    S[Supplier portal user]
  end
  subgraph Edge
    N[nginx<br/>TLS, rate limit, request id]
  end
  subgraph App["SupplySphere (docker compose)"]
    WEB[Next.js 15 web<br/>App Router · TanStack Query]
    API[Express API<br/>REST /api/v1 · RBAC · workflows]
    WK[Worker<br/>BullMQ consumer]
    PLN[FastAPI planning & analytics<br/>stateless compute]
    PG[(PostgreSQL 16<br/>system of record)]
    R[(Redis 7<br/>queue + cache)]
  end
  subgraph Sandboxes["External (SANDBOX MOCKS)"]
    SUP[Supplier API mock]
    CAR[Carrier / shipping mock]
  end
  Users --> N --> WEB
  WEB -- "/api/v1 (same-origin rewrite)" --> API
  API --> PG
  API --> R
  WK --> R
  WK --> PG
  API -- "dataset → JSON result" --> PLN
  WK -- "PO transmission (retry, idempotency key)" --> SUP
  API -- "label booking (idempotency key)" --> CAR
  CAR -. "signed webhook (HMAC)" .-> API
```

| Service | Owns | Does not own |
|---|---|---|
| **Express API** (`apps/api`) | All business data and rules: suppliers, POs, receipts, stock ledger, lots, BOMs, work orders, reservations, batches, inspections, dispatch, audit log, users | Heavy computation (delegates to planning) |
| **Worker** (same image, `dist/src/worker.js`) | Executing queued jobs (supplier PO transmission) | Any data of its own — job state lives in `JobRecord` rows |
| **FastAPI planning** (`services/planning`) | Algorithms only: MRP, reorder points, forecast, capacity, shortages, analytics | **No database.** Every call carries its dataset; it never writes business data |
| **Next.js web** (`apps/web`) | Presentation, client-side validation for fast feedback | Authorization or business rules (server enforces everything) |
| **PostgreSQL** | System of record | — |
| **Redis** | BullMQ queue, read-through cache for analytics (60 s) | Anything authoritative — losing Redis loses no business data |

**Why a stateless planning service?** It keeps exactly one owner per entity (no duplicated authoritative data, no sync problems), makes every calculation reproducible from its input (the sample request/response pair in `services/planning/sample_data` is a full regression fixture), and lets the service scale or fail independently — if it is down, `/planning/*` and `/analytics/*` return `503 DEPENDENCY_UNAVAILABLE` while all transactional workflows keep working (tested in `planning-ops.test.ts`).

## 2. Request lifecycle (browser → database → back)

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser (planner)
  participant N as Next.js
  participant A as Express API
  participant DB as PostgreSQL
  B->>N: POST /api/v1/work-orders/:id/reserve (Bearer JWT)
  N->>A: rewrite → api:4000
  A->>A: request id · helmet · JSON parse · authenticate (JWT → load user + warehouse scope)
  A->>A: requirePerm("wo:plan") · assertWarehouseAccess
  A->>DB: BEGIN, then SELECT … FROM "WorkOrder" FOR UPDATE
  A->>A: explode BOM (unit conversion + scrap), sort lines by itemId
  loop each component (fixed order)
    A->>DB: UPDATE StockBalance SET reserved = reserved + q WHERE onHand − reserved ≥ q
    DB-->>A: 1 row (reserved) / 0 rows (shortage)
  end
  alt any shortage
    A->>DB: ROLLBACK (all-or-nothing)
    A-->>B: 409 INSUFFICIENT_MATERIAL {shortages}
  else all reserved
    A->>DB: INSERT MaterialReservation, UPDATE WorkOrder status, INSERT AuditLog, COMMIT
    A-->>B: 200 {data: workOrder}
  end
  B->>B: TanStack Query invalidates work-orders, inventory, dashboard
```

## 3. Data model (ER)

```mermaid
erDiagram
  Plant ||--o{ Warehouse : has
  Plant ||--o{ WorkCenter : has
  Warehouse ||--o{ Bin : has
  Warehouse ||--o{ StockBalance : holds
  Item ||--o{ StockBalance : "balance per warehouse"
  Item ||--o{ StockLot : "lots (FIFO)"
  Item ||--o{ Bom : "product of"
  Bom ||--|{ BomLine : contains
  Item ||--o{ BomLine : "component in"
  Supplier ||--o{ PurchaseOrder : receives
  Supplier ||--o{ User : "portal users"
  PurchaseOrder ||--|{ PurchaseOrderLine : has
  PurchaseOrder ||--o{ GoodsReceipt : "received by"
  GoodsReceipt ||--|{ GoodsReceiptLine : has
  PurchaseOrderLine ||--o{ GoodsReceiptLine : fulfils
  GoodsReceiptLine ||--|| StockLot : "creates lot"
  Bom ||--o{ WorkOrder : "version used"
  WorkCenter ||--o{ WorkOrder : runs
  WorkOrder ||--o{ MaterialReservation : reserves
  WorkOrder ||--o{ ProductionBatch : produces
  ProductionBatch ||--o{ MaterialConsumption : consumed
  StockLot ||--o{ MaterialConsumption : "drawn from"
  ProductionBatch ||--|| StockLot : "finished lot"
  ProductionBatch ||--o{ QualityInspection : inspected
  ProductionBatch ||--o{ DispatchLine : shipped
  DispatchOrder ||--|{ DispatchLine : has
  DispatchOrder ||--o{ Shipment : "carrier label"
  StockLedger }o--|| Item : "movement of"
  User ||--o{ UserWarehouse : "scoped to"
  Warehouse ||--o{ UserWarehouse : ""
  User ||--o{ RefreshToken : sessions
```

Supporting tables: `Unit`, `UnitConversion`, `DemandHistory`, `DowntimeEvent`, `AuditLog`, `IdempotencyRecord`, `JobRecord`, `IntegrationEvent`.
Full definitions: `apps/api/prisma/schema.prisma`; SQL: `apps/api/prisma/migrations/`.

### Integrity rules enforced by the database (`20261204000100_integrity_constraints`)
| Rule | Mechanism |
|---|---|
| Stock never negative; reservations never exceed on-hand | `CHECK (onHand >= 0)`, `CHECK (reserved >= 0 AND reserved <= onHand)` |
| Lot remaining within `[0, initial]` | `CHECK` |
| One goods receipt per supplier delivery note per PO | `UNIQUE (poId, deliveryNote)` |
| One ACTIVE BOM per product | partial unique index `WHERE status = 'ACTIVE'` |
| Ledger and audit log are append-only | `BEFORE UPDATE OR DELETE` trigger raises |
| Positive quantities on PO/BOM/WO/dispatch lines | `CHECK` |
| Concurrency-safe document numbers | `document_number_seq` sequence |

## 4. Concurrency control (capstone)

Competing work orders for the same raw material are resolved **in the database**, not in application memory:

1. **Conditional atomic updates.** `tryReserve` executes `UPDATE "StockBalance" SET reserved = reserved + :q WHERE … AND "onHand" - reserved >= :q`. PostgreSQL row-locks the balance; a concurrent transaction waits, re-evaluates the predicate against the committed row, and updates 0 rows if the stock is gone. No read-modify-write race is possible.
2. **All-or-nothing per work order.** All components are reserved inside one transaction; one shortage throws and rolls back every reservation of that order.
3. **Deadlock avoidance.** Components are always locked in `itemId` order.
4. **Idempotent state changes.** The work-order row is locked `FOR UPDATE` and the transition is validated, so a double-click reserves once (`409` on the second).
5. **FIFO lot picking** under `SELECT … FOR UPDATE`; if lots cannot cover what the balance claims, the transaction aborts with `STOCK_MISMATCH` instead of silently drifting.
6. **Backstop:** CHECK constraints reject any write that would still over-allocate (mapped to `409 INTEGRITY_VIOLATION`).

Isolation level is READ COMMITTED + explicit locking (cheaper than SERIALIZABLE retries; correctness comes from the predicates above). Proven by `production.test.ts › CAPSTONE` (6 concurrent work orders, 1,000 free cells, exactly 2 win, reserved = 804, ledger = balance).

## 5. Idempotency, retries and duplicate events

| Situation | Protection |
|---|---|
| Client retries `POST …/receipts` or `POST /dispatch` | `Idempotency-Key` header → stored response replayed (`Idempotent-Replayed: true`) |
| Same delivery note booked twice (incl. EDI ASN re-sent) | DB unique `(poId, deliveryNote)` → `409 DUPLICATE_RECEIPT` |
| PO transmitted twice | `JobRecord.dedupeKey = sendPO:<poId>` + supplier-side idempotency key |
| Carrier label requested twice (retry after DB failure) | provider idempotency key `dsp-<id>` returns the same label |
| Webhook delivered twice | `IntegrationEvent (source, eventId)` unique → `{duplicate:true}` |
| Planning service timeout | 3 attempts with backoff (pure compute → safe to retry), then 503 |
| Job exhausted retries | `JobRecord.status = FAILED` + `/ops/jobs/:id/retry` (admin) |

Non-idempotent business actions (receipts, reservations, shipping) are **never** retried blindly by the server.

## 6. Security model
* JWT access tokens (15 min, HS256, issuer-checked) + opaque refresh tokens (SHA-256 hashed at rest) with **rotation and reuse detection** (reusing a rotated token revokes the whole session family; 10 s grace for racing tabs, never after logout).
* User loaded on every request → deactivation is immediate.
* **RBAC** permission matrix (`lib/auth.ts › PERMISSIONS`) + **resource-level scope**: warehouse assignments (`UserWarehouse`), supplier portal users see only their own supplier's sent POs (others → 404, not 403, to avoid enumeration).
* **Approval limits** per user and **segregation of duties** (creator cannot approve).
* Stock adjustments: reason code + note required, above-threshold adjustments need ADMIN, every one audited and ledgered.
* Login rate limit, bcrypt, helmet headers, CORS allow-list, request-size limits, CSV formula-injection neutralisation, HMAC webhook verification with constant-time compare, no stack traces or secrets in responses, log redaction of auth headers/passwords.

## 7. Observability
* `X-Request-Id` propagated browser → nginx → API → planning service and stored on audit rows.
* Structured JSON logs (pino / Python logging).
* `GET /health` (liveness), `GET /ready` (DB required; Redis/planning reported as degraded), `GET /metrics` (Prometheus text: request counts/latency per route, business events such as `reservation_rejected`, `duplicate_receipt_blocked`, `job_failed:*`).
* Incident console `GET /ops/incidents` (see `INCIDENTS.md`).
* Graceful shutdown on SIGTERM (stop accepting, drain, close pools).

## 8. Trade-offs
| Decision | Alternative | Why |
|---|---|---|
| Prisma 7 client (TS query compiler + `pg` adapter) with hand-written SQL migrations applied by a Prisma-compatible runner | Prisma CLI `migrate dev` | Build sandbox could not download Prisma's Rust schema engine. The runner writes `_prisma_migrations` with Prisma's checksums, so `prisma migrate deploy` works on a normal machine. Raw SQL was needed anyway for CHECKs, partial index and triggers. |
| Monorepo of three apps, one API image used for API + worker + migrations | Microservices per module | Brief asks for compact architecture; modules are separated by folders and CODEOWNERS instead of network hops. |
| Lots + balances + ledger (three representations) | Ledger only | Balances give O(1) availability checks with row locks; lots give FIFO and traceability; ledger gives audit. Reconciliation proves they agree. |
| Single-level BOM explosion at work-order time | Multi-level explosion | Semi-finished goods are produced on their own work orders (realistic for frames/batteries); MRP does full multi-level planning. |
| Access token in memory, refresh token in sessionStorage | httpOnly cookie BFF | Simpler for a same-origin SPA. XSS exposure is the trade-off: React escaping and no `dangerouslySetInnerHTML` reduce it; a strict CSP / cookie BFF is listed as future hardening. |

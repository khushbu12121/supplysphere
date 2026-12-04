# SupplySphere

**Procurement, warehouse, production planning & quality management platform** — Project 15 technical assessment.

Manufacturers manage suppliers, purchase orders, goods receipt, raw materials, warehouses, versioned bills of material, production work orders, material reservations, production batches, quality inspections, finished goods and dispatch — all connected through one append-only stock ledger with batch-level traceability from supplier lot to customer shipment.

> Local build only. Nothing has been deployed, committed or pushed. Deployment and Git configuration are included for future use.

![Dashboard](docs/screenshots/02-dashboard-admin.png)

## Contents
1. [Stack](#stack) · 2. [Architecture](#architecture) · 3. [Folder structure](#folder-structure) · 4. [Database design](#database-design) · 5. [Run it](#run-it) · 6. [Demo users](#demo-users) · 7. [Workflows](#workflows-to-try) · 8. [Tests](#tests) · 9. [API docs](#api-documentation) · 10. [Assessment map](#assessment-map) · 11. [Deployment](#deployment-future-use) · 12. [Limitations & mocks](#known-limitations-and-mocked-integrations)

## Stack
| Layer | Technology |
|---|---|
| Frontend | Next.js 15 (App Router), React 19, TypeScript, Tailwind CSS, TanStack Query v5, Zod, Recharts, lucide icons |
| Core API | Node.js 22, Express 4, TypeScript, Zod validation, JWT (access) + rotating refresh tokens, RBAC, pino logs |
| Database | PostgreSQL 16, Prisma 7 ORM (TS query compiler + `pg` adapter), SQL migrations with CHECK constraints, partial unique index, append-only triggers |
| Planning / analytics | Python 3, FastAPI, Pydantic v2, pytest + HTTPX |
| Jobs & cache | Redis 7, BullMQ worker, durable `JobRecord` table |
| Tests | Vitest + Supertest, pytest + HTTPX, Vitest + React Testing Library, Playwright |
| DevOps | Docker, Docker Compose (health checks, volumes, one-shot migrate job), nginx, GitHub Actions (CI + approval-gated deploy), OpenAPI 3 + Swagger UI, Postman |

## Architecture
```mermaid
flowchart LR
  B[Browser] --> N[nginx TLS] --> W[Next.js web]
  W -- /api/v1 --> A[Express API<br/>business rules · RBAC · ledger]
  A --> P[(PostgreSQL<br/>system of record)]
  A --> R[(Redis<br/>queue · cache)]
  K[Worker] --> R & P
  A -- dataset → result --> F[FastAPI planning<br/>MRP · analytics · stateless]
  K -. idempotent .-> S[Supplier API mock]
  A -. idempotent .-> C[Carrier mock]
  C -. HMAC webhook .-> A
```
* **Express owns all data**; the FastAPI service is pure computation (no DB access), so there is exactly one owner per entity. If planning is down, only `/planning` and `/analytics` degrade (503); transactions keep working.
* **Concurrency-safe stock**: reservations are conditional atomic `UPDATE … WHERE onHand − reserved ≥ qty`, all-or-nothing per work order, locks in a fixed order, backed by DB CHECK constraints.
* Full write-up with request sequence, ER diagram, concurrency, idempotency, security and trade-offs: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**. Rendered diagrams: [`docs/diagrams/`](docs/diagrams) (architecture, ER, request sequence, data flow — `.svg` + `.mmd`).

## Folder structure
```
supplysphere/
├── apps/
│   ├── api/                      Express API + worker
│   │   ├── prisma/               schema.prisma · migrations/ · seed.ts
│   │   ├── scripts/              migrate.ts (Prisma-compatible runner) · schema-to-sql.py
│   │   ├── src/
│   │   │   ├── lib/              auth/RBAC · stock engine · jobs · adapters (mocks) · idempotency · audit · units
│   │   │   ├── modules/          auth · masterdata · suppliers · purchasing · inventory · bom · production
│   │   │   │                     quality · dispatch · planning(+analytics) · integrations · ops · dashboard
│   │   │   ├── app.ts server.ts worker.ts
│   │   └── tests/                Vitest + Supertest suites (incl. capstone & incidents)
│   └── web/                      Next.js app
│       ├── src/app/              one folder per screen (dashboard, purchase-orders, inventory, work-orders, …)
│       ├── src/components/       DataTable · AppShell · FlowBoard · Scanner · TraceView · forms · overlays
│       └── e2e/                  Playwright flows
├── services/planning/            FastAPI: app/ (models, planning, analytics) · tests/ · benchmark.py · sample_data/
├── docs/                         ARCHITECTURE · INCIDENTS · PLANNING · GOVERNANCE · DEPLOYMENT · TEST_REPORT
│                                 openapi.yaml · postman/ · diagrams/ · screenshots/ · test-results/
├── infra/                        nginx · prod compose overlay · backup/restore/deploy scripts · prometheus
├── .github/                      workflows (ci, deploy) · CODEOWNERS · PR & incident templates
├── scripts/gen-api-docs.mjs      generates OpenAPI + Postman from one route table
├── docker-compose.yml · .env.example
```

## Database design
34 tables. Core: `Plant → Warehouse → Bin`, `Item`, `Unit/UnitConversion`, `Supplier`, `PurchaseOrder(+Line)`, `GoodsReceipt(+Line)`, `StockBalance` (on hand / reserved per item × warehouse), `StockLot` (FIFO lots, quarantine/available/rejected), `StockLedger` (append-only movements), `Bom(+Line)` with versions, `WorkCenter`, `WorkOrder`, `MaterialReservation`, `MaterialConsumption` (lot → batch genealogy), `ProductionBatch`, `QualityInspection`, `DispatchOrder(+Line)`, `Shipment`; support: `User/UserWarehouse/RefreshToken`, `AuditLog`, `IdempotencyRecord`, `JobRecord`, `IntegrationEvent`, `DemandHistory`, `DowntimeEvent`.
DB-enforced rules: no negative stock, reserved ≤ on hand, one receipt per delivery note per PO, one active BOM per product, append-only ledger & audit, positive quantities. ER diagram: [docs/diagrams/er-diagram.svg](docs/diagrams/er-diagram.svg).

## Run it

### Option A — Docker Compose (recommended)
```bash
cp .env.example .env        # then replace every change-me value (openssl rand -base64 48)
docker compose up --build
```
| URL | What |
|---|---|
| http://localhost:3000 | Web app |
| http://localhost:4000/api/docs | Swagger UI (Express API) |
| http://localhost:8000/docs | Planning service OpenAPI |
| http://localhost:4000/ready · /metrics | Readiness · Prometheus metrics |

Startup order is enforced by health checks: Postgres & Redis → `migrate` one-shot (migrations + synthetic seed when `SEED_DEMO=true`) → planning → API & worker → web. Data persists in the `pgdata` / `redisdata` volumes. Compose refuses to start without the required secrets.

### Option B — local processes
Prerequisites: Node 22, Python 3.11+, PostgreSQL 16, Redis 7.
```bash
# 1. Planning service
cd services/planning && pip install -r requirements-dev.txt
uvicorn app.main:app --port 8000

# 2. API (new terminal)
cd apps/api && npm ci
cp ../../.env.example .env          # local DATABASE_URL / REDIS_URL / PLANNING_SERVICE_URL
npx prisma generate                 # generates the typed client into src/generated
npm run migrate                     # applies prisma/migrations (or: npm run migrate:prisma)
npm run seed                        # synthetic demo data (wipes the dev database)
npm run dev                         # http://localhost:4000
npm run worker:dev                  # optional: background worker (otherwise jobs run inline)

# 3. Web (new terminal)
cd apps/web && npm ci && npm run dev   # http://localhost:3000 (proxies /api/v1 to :4000)
```

## Demo users
All synthetic. Password for every account: **`SupplySphere@2026`**. The login page lists them for one-click fill.

| Role | Email | Scope / limits |
|---|---|---|
| Admin | admin@supplysphere.test | everything, all plants |
| Procurement officer | procurement@supplysphere.test | Pune + Chennai, approves ≤ ₹2,50,000 |
| Procurement officer 2 | buyer2@supplysphere.test | Pune, approves ≤ ₹1,00,000 |
| Finance officer | finance@supplysphere.test | all plants, approves ≤ ₹50,00,000, audit trail |
| Warehouse operator | warehouse@supplysphere.test | **Pune only** |
| Warehouse operator | warehouse.chennai@supplysphere.test | **Chennai only** |
| Production planner | planner@supplysphere.test | BOMs, MRP, work orders |
| Quality inspector | quality@supplysphere.test | inspections, holds, releases, scrap |
| Supplier | supplier@supplysphere.test | Deccan Alloys portal — own sent POs only |

Seed scenario: *Voltara Mobility* builds e-bikes (frames and battery packs as semi-finished goods) in Pune and 1HP pumps in Chennai; 7 suppliers with realistic delivery/quality history (one blocked, one on hold, one with a flaky API), 16 POs in every state, work orders in every state including one FAILED, batches released / on hold / rejected, dispatches in transit and delivered, 12 months of demand history and 30 days of downtime. Every seeded stock movement goes through the inventory engine, so reconciliation is clean.

## Workflows to try
1. **Procure → stock** — *procurement*: New purchase order → Submit; *finance*: Approve (try *buyer2* on a large PO → limit refusal; try approving your own → SoD refusal); *procurement*: Send (sandbox supplier transmission job); *supplier*: Acknowledge with a date; *warehouse*: Receive goods → repeat the same delivery note → refused.
2. **Plan → make** — *planner*: Planning › Shortages (battery cells for WO of 90 packs), Run MRP, Capacity; Work orders › plan → Reserve materials (try the 90-pack order: all-or-nothing refusal with shortages) → Release → Start → Record output.
3. **Quality → ship** — *quality*: Pass → Release (or Hold/Reject with reason); *warehouse*: Dispatch › New dispatch order → Allocate (held batches are refused) → Ship → tracking.
4. **Trace** — scan or type a batch number (e.g. from Quality) in the top scan box → Trace shows raw-material lots, GRNs, POs, suppliers and customers.
5. **Operations** — *admin*: Operations & incidents (failed WO, supplier delays …), Inventory › Reconciliation, Audit trail, Integrations (CSV import/export, EDI ASN, job retry).

## Tests
```bash
cd apps/api && npm test                    # 91 Vitest+Supertest tests (needs Postgres; starts FastAPI itself)
cd apps/api && npm run test:coverage
cd services/planning && pytest             # 29 pytest/HTTPX tests
cd services/planning && python benchmark.py 1000
cd apps/web && npm test                    # 14 RTL tests
cd apps/web && npm run e2e                 # 6 Playwright flows against a running, freshly seeded stack
                                           # (PW_CHROME_PATH=/path/to/chrome to use an installed browser)
```
API tests use `TEST_DATABASE_URL` (default `postgresql://postgres:postgres@localhost:5432/supplysphere_test`), reset it with all migrations and reseed per suite.

**Latest results (2026-12-04): 140 automated tests, all passing** — API 91 (91% statement coverage), planning 29 (98%), web 14, e2e 6. Details, what each suite proves, and defects found & fixed: **[docs/TEST_REPORT.md](docs/TEST_REPORT.md)**; raw logs in `docs/test-results/`.

## API documentation
* Swagger UI: `/api/docs`; spec: [docs/openapi.yaml](docs/openapi.yaml) (94 operations, generated by `node scripts/gen-api-docs.mjs`; `contract.test.ts` fails if any Express route is undocumented).
* Postman: [docs/postman/SupplySphere.postman_collection.json](docs/postman/SupplySphere.postman_collection.json) — run *Auth › Sign in* first; it stores the token.
* Conventions: base `/api/v1`; `{data, meta}` responses; errors `{error:{code,message,details,requestId}}`; `X-Request-Id` on every response; pagination `page/pageSize(≤200)/q/sort/order`; `Idempotency-Key` on receipts and dispatch creation.
* Key error codes: `INVALID_STATE_TRANSITION`, `INSUFFICIENT_MATERIAL`, `INSUFFICIENT_STOCK`, `DUPLICATE_RECEIPT`, `OVER_RECEIPT`, `QUALITY_HOLD`, `STOCK_MISMATCH`, `INVALID_BOM`, `SUPPLIER_BLOCKED`, `FORBIDDEN`, `DEPENDENCY_UNAVAILABLE`.

## Assessment map
| # | Assessment | Where |
|---|---|---|
| 1 | Manufacturing frontend | `apps/web` — role dashboards with material-flow board, 17 screens, tables with search/sort/pagination, forms with validation, confirm dialogs, toasts, loading/empty/error states, responsive; screenshots in `docs/screenshots` |
| 2 | Backend APIs | `apps/api/src/modules/*` — 94 operations |
| 3 | Supply chain database | `prisma/schema.prisma`, migrations, DB constraints & triggers, seed |
| 4 | Industrial authorization | `lib/auth.ts` permission matrix, warehouse scope, supplier portal, approval limits + SoD, audited threshold-limited adjustments |
| 5 | Python MRP & planning | `services/planning/app/planning.py`, `docs/PLANNING.md`, benchmark, sample I/O |
| 6 | FastAPI operations analytics | `services/planning/app/analytics.py` + Reports screen |
| 7 | Production workflow engine | `modules/production.ts`, `quality.ts`, `dispatch.ts`, `lib/stock.ts` |
| 8 | Supply chain integrations | supplier API mock + job, carrier mock + signed webhook, scanner (keyboard wedge + camera BarcodeDetector), CSV import/export, EDI 850/856-style |
| 9 | Docker stack | `docker-compose.yml`, 3 Dockerfiles, health checks, volumes, worker, migrate job, nginx profile |
| 10 | Git domain governance | `docs/GOVERNANCE.md`, `.github/CODEOWNERS`, PR/incident templates, commitlint |
| 11 | CI/CD | `.github/workflows/ci.yml`, `deploy.yml` (staging → approval → production) |
| 12 | Inventory & production testing | `apps/api/tests/*` (concurrency, BOM/unit math, duplicates, traceability, holds) |
| 13 | API documentation | OpenAPI + Swagger + Postman + contract test |
| 14 | Deployment | `docs/DEPLOYMENT.md`, prod overlay, deploy/backup/restore scripts, monitoring config |
| 15 | Incident simulation | `docs/INCIDENTS.md`, `/operations` console, tests in `planning-ops.test.ts` |
| ★ | Capstone (competing orders) | `production.test.ts › CAPSTONE`, `ARCHITECTURE.md §4` |

## Deployment (future use)
Not performed. See **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**: single-VM topology behind nginx/TLS with private Postgres/Redis, immutable images from GHCR, approval-gated production, migrations as a one-shot job before rollout with automatic rollback, verified backups (`infra/scripts/backup.sh`) and scratch-DB restore with ledger integrity check (`restore.sh`), Prometheus metrics and alert suggestions.

## Known limitations and mocked integrations
| Area | Status |
|---|---|
| Supplier API | **Sandbox mock** in-process (`lib/adapters.ts`): deterministic confirmations, idempotency keys, injectable transient failures (`MOCK_FAILURE_RATE`, `apiEndpoint: mock://flaky`). No real supplier is contacted. |
| Shipping carrier | **Sandbox mock**: label/tracking numbers, simulated tracking progression, HMAC-signed webhook contract. No real shipments. |
| EDI | Simplified X12-inspired 850/856 segments — **not** certified X12/EDIFACT. |
| Barcode/QR | Hardware scanners (keyboard wedge) and manual entry work everywhere; camera scanning uses the browser `BarcodeDetector` API (Chromium-based browsers). Labels are not printed. |
| Prisma migrations | Hand-written SQL in Prisma's folder format applied by `scripts/migrate.ts` (records Prisma-compatible checksums). Prisma CLI `migrate dev` was unavailable in the build sandbox; `prisma migrate deploy` works on a normal machine. |
| Docker | Compose and Dockerfiles validated (`docker compose config`) and every container command run as a process, but images were **not built** here (no Docker daemon in the sandbox). |
| CI/CD | Workflows written and syntax-checked, never executed (no remote, by instruction). |
| Production order BOM explosion | Single-level per work order (semi-finished goods have their own work orders); MRP plans multi-level. |
| Units | Linear conversions only (KG/G, M/CM, L/ML); no item-specific pack conversions. |
| Currency | Single currency (INR). |
| Auth hardening | Refresh token in `sessionStorage` (XSS trade-off documented); add a strict CSP or httpOnly-cookie BFF for production; no MFA/SSO. |
| Analytics | Computed on request (60 s cache for supplier performance); no data warehouse. |

All data is synthetic. No real credentials or personal data are included.

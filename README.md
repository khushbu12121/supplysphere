# SupplySphere

**Procurement, Warehouse, Production Planning & Quality Management Platform**

SupplySphere is a full-stack manufacturing and supply-chain management platform developed as **Project 15 — Technical Assessment**.

It brings procurement, supplier management, warehouse inventory, production planning, quality control and dispatch operations together in one system. It provides end-to-end batch traceability, role-based access control and an append-only inventory ledger to maintain reliable stock records.

Manufacturers can manage suppliers, purchase orders, goods receipts, raw materials, warehouses, versioned bills of materials, production work orders, material reservations, production batches, quality inspections, finished goods and customer shipments through a connected workflow.

> **Project status:** The application has been built and tested locally, and its source code is maintained in GitHub. Its GitHub Actions CI pipeline has successfully completed all six jobs. No production/cloud deployment has been performed. Deployment configuration and workflows are included for future use.

**GitHub Repository:** https://github.com/khushbu12121/supplysphere

![SupplySphere Dashboard](docs/screenshots/02-dashboard-admin.png)

---

## Contents

1. [Technology Stack](#technology-stack)
2. [System Architecture](#system-architecture)
3. [Project Structure](#project-structure)
4. [Database Design](#database-design)
5. [Getting Started](#getting-started)
6. [Demo Accounts](#demo-accounts)
7. [Key Workflows](#key-workflows)
8. [Incident Simulation and Recovery](#incident-simulation-and-recovery)
9. [Testing and Verification](#testing-and-verification)
10. [API Documentation](#api-documentation)
11. [Assessment Mapping](#assessment-mapping)
12. [Deployment](#deployment)
13. [Known Limitations](#known-limitations)

---

## Technology Stack

| Layer | Technologies |
|---|---|
| Frontend | Next.js 15, React 19, TypeScript, Tailwind CSS, TanStack Query v5, Zod, Recharts, Lucide Icons |
| Core API | Node.js 22, Express 4, TypeScript, Zod, JWT authentication, rotating refresh tokens, RBAC, Pino |
| Database | PostgreSQL 16, Prisma 7, PostgreSQL adapter, SQL migrations, constraints and triggers |
| Planning & Analytics | Python 3, FastAPI, Pydantic v2 |
| Background Jobs & Cache | Redis 7, BullMQ, durable JobRecord table |
| API Testing | Vitest, Supertest |
| Python Testing | pytest, HTTPX |
| Frontend Testing | Vitest, React Testing Library |
| End-to-End Testing | Playwright |
| DevOps & Infrastructure | Docker, Docker Compose, Nginx, GitHub Actions |
| API Documentation | OpenAPI 3, Swagger UI, Postman |

---

## System Architecture

SupplySphere follows a modular full-stack architecture.

The Express API owns business logic and persistent data. The Python FastAPI service handles planning and analytics calculations. Redis supports caching and background jobs, while PostgreSQL acts as the primary system of record.

```mermaid
flowchart LR
    B[Browser] --> N[Nginx / TLS]
    N --> W[Next.js Web Application]

    W -->|REST API| A[Express API]

    A --> P[(PostgreSQL)]
    A --> R[(Redis)]Redis)]

    K[BullMQ Worker] --> R
    K --> P

    A -->|Planning requests| F[FastAPI Planning and Analytics]

    A -.->|Supplier integration mock| S[Supplier API]
    A -.->|Carrier integration mock| C[Carrier API]

    C -.->|Signed webhook| A
```

### Architecture Principles

- **Single data ownership:** Express owns persistent business entities. FastAPI is stateless and performs computation without directly accessing the database.
- **Inventory consistency:** Stock movements are maintained through an append-only stock ledger.
- **Concurrency safety:** Material reservations use conditional atomic database updates and transactional operations.
- **Role-based authorization:** API access is controlled through permissions, warehouse scopes and approval limits.
- **Service isolation:** If the planning service is unavailable, planning and analytics functionality can degrade independently from core procurement and inventory transactions.
- **Background processing:** Redis and BullMQ support asynchronous jobs, with job records persisted in PostgreSQL.

For detailed design decisions, request sequences, entity relationships, security controls, concurrency handling and trade-offs, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

Architecture, ER, request-sequence and data-flow diagrams are available in [docs/diagrams/](docs/diagrams/).

---

## Project Structure

```text
supplysphere/
│
├── apps/
│   ├── api/
│   │   ├── prisma/
│   │   │   ├── schema.prisma
│   │   │   ├── migrations/
│   │   │   └── seed.ts
│   │   ├── scripts/
│   │   ├── src/
│   │   │   ├── lib/
│   │   │   ├── modules/
│   │   │   ├── app.ts
│   │   │   ├── server.ts
│   │   │   └── worker.ts
│   │   └── tests/
│   │
│   └── web/
│       ├── src/
│       │   ├── app/
│       │   └── components/
│       └── e2e/
│
├── services/
│   └── planning/
│       ├── app/
│       │   ├── models.py
│       │   ├── planning.py
│       │   └── analytics.py
│       ├── tests/
│       ├── sample_data/
│       └── benchmark.py
│
├── docs/
│   ├── ARCHITECTURE.md
│   ├── DEPLOYMENT.md
│   ├── GOVERNANCE.md
│   ├── INCIDENTS.md
│   ├── PLANNING.md
│   ├── TEST_REPORT.md
│   ├── diagrams/
│   ├── screenshots/
│   ├── test-results/
│   ├── evidence/
│   ├── postman/
│   └── openapi.yaml
│
├── infra/
│   ├── nginx/
│   ├── backup/
│   ├── scripts/
│   └── monitoring/
│
├── scripts/
│   └── gen-api-docs.mjs
│
├── .github/
│   └── workflows/
│       ├── ci.yml
│       └── deploy.yml
│
├── docker-compose.yml
├── .env.example
├── .dockerignore
└── README.md
```

---

## Database Design

SupplySphere uses PostgreSQL as its primary database, with **34 tables** covering procurement, inventory, production, quality, dispatch, authentication and operations.

### Core Entities

| Domain | Main Entities |
|---|---|
| Organization | Plant, Warehouse, Bin |
| Master Data | Item, Unit, UnitConversion, Supplier |
| Procurement | PurchaseOrder, PurchaseOrderLine |
| Goods Receipt | GoodsReceipt, GoodsReceiptLine |
| Inventory | StockBalance, StockLot, StockLedger |
| Production | BOM, BOMLine, WorkCenter, WorkOrder |
| Material Planning | MaterialReservation, MaterialConsumption |
| Manufacturing | ProductionBatch |
| Quality | QualityInspection |
| Dispatch | DispatchOrder, DispatchOrderLine, Shipment |
| Authentication | User, UserWarehouse, RefreshToken |
| Operations | AuditLog, IdempotencyRecord, JobRecord, IntegrationEvent, DemandHistory, DowntimeEvent |

### Database-Level Integrity

The database enforces important business rules:

- Stock quantities cannot become negative.
- Reserved quantities cannot exceed available on-hand quantities.
- A purchase order cannot receive the same delivery note more than once.
- Only one active BOM is allowed per product.
- Stock ledger and audit records are append-only.
- Quantity constraints prevent invalid or non-positive movements.

The entity relationship diagram is available here:

[View ER Diagram](docs/diagrams/er-diagram.svg)

---

## Getting Started

### Prerequisites

For the recommended Docker setup:

- Docker Desktop
- Docker Compose
- Git

For running services individually:

- Node.js 22
- Python 3.11+
- PostgreSQL 16
- Redis 7

### Option A — Run with Docker Compose (Recommended)

**1. Clone the repository**

```bash
git clone https://github.com/khushbu12121/supplysphere.git
cd supplysphere
```

**2. Create the environment file**

Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

Linux/macOS:

```bash
cp .env.example .env
```

**3. Configure environment variables**

Open `.env` and replace all placeholder `change-me` values with secure values.

Generate secrets using:

```bash
openssl rand -base64 48
```

Do not commit `.env` or any file containing real credentials.

**4. Build and start the application**

```bash
docker compose up --build -d
```

**5. Check running services**

```bash
docker compose ps
```

### Application URLs

The current Docker Compose configuration publishes the services on the following host ports:

| URL | Description |
|---|---|
| http://localhost:3015 | Next.js Web Application |
| http://localhost:4015/api/docs | Express API Swagger UI |
| http://localhost:8015/docs | FastAPI Planning Documentation |
| http://localhost:4015/ready | API Readiness |
| http://localhost:4015/metrics | Prometheus Metrics |

The Compose configuration manages PostgreSQL, Redis, database migration, planning, API, worker and web services.

Startup dependencies use health checks so that the application services start after their required dependencies are ready.

Persistent data is stored in Docker volumes.

### Option B — Run Services Individually

This option requires PostgreSQL and Redis to be running separately.

**1. Start the Planning Service**

```bash
cd services/planning
pip install -r requirements-dev.txt
uvicorn app.main:app --port 8000
```

**2. Start the API**

Open another terminal:

```bash
cd apps/api
npm ci
npx prisma generate
npm run migrate
npm run seed
npm run dev
```

To start the background worker:

```bash
npm run worker:dev
```

**3. Start the Frontend**

Open another terminal:

```bash
cd apps/web
npm ci
npm run dev
```

The local development services use the default ports configured for the individual applications. Configure the database, Redis and planning-service environment variables before starting the API.

> **Important:** `npm run seed` inserts synthetic demo data and resets the development database. Do not run it against a database containing data you need to preserve.

---

## Demo Accounts

All accounts and operational data are synthetic.

**Demo password:** `SupplySphere@2026`

| Role | Email | Access |
|---|---|---|
| Admin | admin@supplysphere.test | All operations and plants |
| Procurement Officer | procurement@supplysphere.test | Pune and Chennai; approval limit ₹2,50,000 |
| Procurement Officer 2 | buyer2@supplysphere.test | Pune; approval limit ₹1,00,000 |
| Finance Officer | finance@supplysphere.test | All plants; approval limit ₹50,00,000 |
| Warehouse Operator | warehouse@supplysphere.test | Pune warehouse |
| Warehouse Operator | warehouse.chennai@supplysphere.test | Chennai warehouse |
| Production Planner | planner@supplysphere.test | BOM, MRP and work orders |
| Quality Inspector | quality@supplysphere.test | Inspections, holds, releases and scrap |
| Supplier | supplier@supplysphere.test | Own supplier portal and purchase orders |

The login screen also provides demo-account selection for convenient testing.

### Seed Scenario

The demo environment represents Voltara Mobility, a manufacturer producing e-bikes and industrial pumps across Pune and Chennai.

It includes:

- Suppliers with different delivery and quality histories.
- Purchase orders in different lifecycle states.
- Work orders in multiple states, including a failed order.
- Production batches that are released, on hold or rejected.
- Dispatch orders in transit and delivered.
- Historical demand and downtime records.
- Inventory transactions maintained through the stock engine.

This synthetic scenario supports testing of procurement, production, quality and inventory workflows.

---

## Key Workflows

### 1. Procurement to Inventory

1. Create a purchase order using the procurement account.
2. Submit it for approval.
3. Approve it using the finance account.
4. Send the purchase order through the supplier integration mock.
5. Acknowledge the order from the supplier portal.
6. Receive goods through the warehouse account.
7. Attempt to reuse the same delivery note to verify duplicate-receipt protection.

### 2. Material Planning and Production

1. Open Planning and review material shortages.
2. Run MRP.
3. Review production capacity.
4. Create or open a work order.
5. Reserve required materials.
6. Test an order with insufficient material to verify all-or-nothing reservation.
7. Release and start the work order.
8. Record production output.

### 3. Quality and Dispatch

1. Open a production batch.
2. Perform a quality inspection.
3. Pass, hold or reject the batch with a reason.
4. Attempt to allocate a held batch and verify that allocation is refused.
5. Create a dispatch order.
6. Allocate finished goods.
7. Ship the order and review tracking information.

### 4. Batch Traceability

Use the batch scan box to search for a production batch.

The traceability view connects production batches to:

- Raw material lots.
- Goods receipts.
- Purchase orders.
- Suppliers.
- Finished goods.
- Dispatches and customer shipments.

### 5. Operations and Incident Management

The Operations section supports operational review, incident investigation, system diagnostics and recovery.

It provides visibility into:

- Failed work orders and supplier delays.
- Production backlog and planning status.
- Inventory reconciliation and stock mismatches.
- Audit trail and request correlation.
- Integration events and background jobs.
- Health checks, readiness and Prometheus metrics.
- CSV import/export and EDI ASN processing.
- Scanner-assisted batch investigation and traceability.
- Controlled retry of failed integration jobs.

See the dedicated [Incident Simulation and Recovery](#incident-simulation-and-recovery) section for the implemented failure scenarios and recovery behavior.

---

## Incident Simulation and Recovery

**Assessment 15 — Incident Simulation**

SupplySphere implements incident scenarios that exercise the operational failure lifecycle:

**Reproduce → Detect → Contain → Resolve/Recover → Regression Test**

The scenarios cover inventory integrity, production failures, supplier reliability, planning-service availability and integration recovery.

### Implemented Incident Scenarios

| # | Incident | Simulation, Detection and Recovery |
|---|---|---|
| 1 | **Stock Mismatch** | Simulates an out-of-band database stock modification. Inventory reconciliation detects the discrepancy, unsafe stock issues are blocked, and resolution is verified. |
| 2 | **Incorrect BOM** | Simulates an incorrect BOM or unit configuration. The incident workflow flags the problem and prevents material reservation using the invalid BOM. |
| 3 | **Failed Work Order** | Simulates production failure. Material reservations are released and the work order supports recovery of the remaining production quantity. |
| 4 | **Supplier Delay** | Represents delayed supplier activity in the operational incident context so procurement and production impact can be reviewed. |
| 5 | **Production Backlog** | Exposes outstanding production workload for planning, capacity and operational review. |
| 6 | **Flaky Supplier API** | Simulates transient supplier integration failures, retry exhaustion, a job entering `FAILED` state and controlled retry-based recovery. |
| 7 | **Planning Service Outage** | Simulates FastAPI unavailability. Planning and analytics return a safe `503` response while core transactional APIs continue to work. |

### Incident Handling and Recovery Capabilities

**Inventory integrity**
- Detects stock discrepancies through reconciliation.
- Blocks unsafe inventory issues when a mismatch exists.
- Supports investigation of inventory movements and ledger history.

**Production incident handling**
- Identifies failed work orders.
- Releases material reservations on failure.
- Supports recovery of remaining production quantities.
- Flags incorrect BOM configurations before unsafe reservations.
- Provides production backlog visibility for operational review.

**Supplier and integration resilience**
- Simulates supplier API failures.
- Tracks failed background integration jobs.
- Supports controlled retry after transient failures.
- Uses idempotent integration handling to reduce duplicate processing.
- Provides visibility into supplier-delay scenarios.

**Service availability and diagnostics**
- Provides health and readiness checks.
- Exposes Prometheus metrics.
- Uses request correlation IDs for diagnostics.
- Gracefully isolates planning-service failures from core transactional operations.
- Returns structured API errors for failed requests.

**Operational investigation**
- Audit trail inspection.
- Inventory reconciliation.
- Integration event review.
- Background job monitoring and retry.
- CSV and EDI ASN processing.
- Scanner-based batch lookup and traceability.

### Automated Incident Verification

The automated tests verify important incident behaviors, including:

- Stock mismatch detection, unsafe issue prevention and resolution.
- Incorrect BOM detection and reservation blocking.
- Failed work-order reservation release and recovery.
- Supplier delay and production backlog scenarios.
- Flaky supplier API failure followed by controlled retry and successful recovery.
- Planning-service outage with safe `503` behavior while transactional APIs remain functional.

**Implementation and documentation:**

- `docs/INCIDENTS.md`
- `apps/api/tests/planning-ops.test.ts`
- Related procurement and production regression suites.

The Operations console provides the user-facing interface for investigating operational issues, while the API tests verify the underlying detection, safety and recovery behavior.

---

## Testing and Verification

SupplySphere includes automated testing at the API, planning-service, frontend and end-to-end levels.

### Test Suites

| Component | Framework | Tests | Result |
|---|---|---:|---|
| Core API | Vitest + Supertest | 91 | Passed |
| Planning Service | pytest + HTTPX | 29 | Passed |
| Frontend | Vitest + React Testing Library | 14 | Passed |
| End-to-End | Playwright | 6 | Passed |
| **Total** | | **140** | **Passed** |

### Latest API Coverage

The full API coverage run completed successfully on December 4, 2026.

| Metric | Coverage |
|---|---:|
| Statements | 90.84% |
| Branches | 77.84% |
| Functions | 93.26% |
| Lines | 90.84% |

### GitHub Actions — Latest CI Verification

**CI Pipeline: Successful**

The SupplySphere GitHub Actions CI workflow completed successfully on **December 5, 2026**.

| Detail | Result |
|---|---|
| Workflow | CI |
| Run | #8 |
| Commit | `1749cf1` |
| Branch | `main` |
| Overall status | **Success** |
| Total duration | 4 minutes 40 seconds |

All six CI jobs completed successfully:

| CI Job | Result |
|---|---|
| API — Typecheck, migrations and tests | Passed |
| Planning — pytest and benchmark | Passed |
| Web — Typecheck, unit tests and build | Passed |
| Security scans | Passed |
| Docker images build | Passed |
| End-to-end — Docker Compose and Playwright | Passed |

The E2E workflow uses `http://localhost:3015`, matching the web service's Docker Compose host port.

The pipeline also builds Docker images and performs security checks.

**Note:** CI success confirms that the automated workflow passed. It does not mean the application has been deployed to a production environment.

### Run Tests

**API tests**

```bash
cd apps/api
npm test
```

**API tests with coverage**

```bash
npm run test:coverage
```

**Planning service tests**

```bash
cd services/planning
pytest
```

**Planning benchmark**

```bash
python benchmark.py 1000
```

**Frontend tests**

```bash
cd apps/web
npm test
```

**Playwright end-to-end tests**

```bash
cd apps/web
npm run e2e
```

API tests require a separate test database through `TEST_DATABASE_URL`. The test setup applies migrations and prepares synthetic test data.

More information about test coverage, tested scenarios, defects found and fixes is documented in:

[docs/TEST_REPORT.md](docs/TEST_REPORT.md)

Raw test results and supporting evidence are available under `docs/test-results/`.

---

## API Documentation

SupplySphere exposes REST APIs through the Express backend.

- **API base path:** `/api/v1`
- **Swagger UI:** `/api/docs`
- **OpenAPI specification:** [docs/openapi.yaml](docs/openapi.yaml)
- **Postman collection:** [docs/postman/SupplySphere.postman_collection.json](docs/postman/SupplySphere.postman_collection.json)

The generated OpenAPI specification contains **94 documented operations** across 86 paths.

### API Conventions

- Standard response structure: `{ data, meta }`.
- Standard error structure: `{ error: { code, message, details, requestId } }`.
- `X-Request-Id` is included in API responses.
- Pagination supports `page`, `pageSize`, `q`, `sort` and `order`.
- Maximum page size: 200.
- Idempotency keys are supported on receipt and dispatch creation operations.

### Important Error Codes

- `INVALID_STATE_TRANSITION`
- `INSUFFICIENT_MATERIAL`
- `INSUFFICIENT_STOCK`
- `DUPLICATE_RECEIPT`
- `OVER_RECEIPT`
- `QUALITY_HOLD`
- `STOCK_MISMATCH`
- `INVALID_BOM`
- `SUPPLIER_BLOCKED`
- `FORBIDDEN`
- `DEPENDENCY_UNAVAILABLE`

The Postman collection includes organized API requests. Run **Auth → Sign in** first to populate the authentication token.

---

## Assessment Mapping

The following table maps the technical assessment areas to their implementation locations.

| # | Assessment Area | Implementation |
|---|---|---|
| 1 | Manufacturing Frontend | `apps/web` — dashboards, operational screens, tables, forms and responsive layouts |
| 2 | Backend APIs | `apps/api/src/modules/` — 94 documented operations |
| 3 | Supply Chain Database | Prisma schema, SQL migrations, constraints, triggers and seed data |
| 4 | Industrial Authorization | Authentication, RBAC, warehouse scopes, supplier portal, approval limits and segregation of duties |
| 5 | Python MRP and Planning | `services/planning/app/planning.py`, benchmark and sample data |
| 6 | Operations Analytics | `services/planning/app/analytics.py` and frontend reports |
| 7 | Production Workflow Engine | Production, quality, dispatch and stock modules |
| 8 | Supply Chain Integrations | Supplier and carrier mocks, signed webhooks, CSV, EDI and scanner support |
| 9 | Docker Stack | Dockerfiles, Compose, health checks, volumes, worker and migration service |
| 10 | Git Domain Governance | `docs/GOVERNANCE.md`, CODEOWNERS, PR templates and commitlint |
| 11 | CI/CD | `.github/workflows/ci.yml` and `.github/workflows/deploy.yml` |
| 12 | Inventory and Production Testing | API suites covering concurrency, BOM calculations, duplicates, traceability and quality holds |
| 13 | API Documentation | OpenAPI, Swagger UI, Postman and contract tests |
| 14 | Deployment | `docs/DEPLOYMENT.md`, production Compose overlay, backup/restore scripts and monitoring configuration |
| 15 | Incident Simulation and Recovery | `docs/INCIDENTS.md`, Operations console, stock mismatch detection and containment, incorrect-BOM blocking, failed work-order recovery, supplier-delay and production-backlog scenarios, flaky supplier API retry, planning-outage graceful degradation and regression tests |
| ★ | Capstone Scenario | Competing production orders, stock allocation and concurrency tests |

**Assessment 14 note:** Deployment architecture, configuration and operational scripts are included, but a production/cloud deployment has not been performed.

---

## Deployment

**Production deployment has not been performed.**

Deployment configuration is prepared for future use and documented in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

The planned deployment design includes:

- Single-VM application topology behind Nginx and TLS.
- Private PostgreSQL and Redis services.
- Immutable container images.
- GitHub Actions deployment workflow.
- Staging and approval-gated production rollout.
- Migration execution before application rollout.
- Backup and restore scripts.
- Prometheus metrics and monitoring configuration.

The deployment workflow is maintained separately from the regular CI workflow. A successful local build or CI run does not mean the application has been deployed to production.

---

## Known Limitations

| Area | Current Implementation / Limitation |
|---|---|
| Supplier Integration | Sandbox mock with deterministic confirmations, idempotency keys and configurable transient failures. No real supplier system is contacted. |
| Shipping Carrier | Sandbox carrier mock with simulated tracking and HMAC-signed webhook contract. No real shipments are created. |
| EDI | Simplified X12-inspired 850/856 segments. Not certified X12 or EDIFACT integration. |
| Barcode and QR | Manual entry and keyboard-wedge scanners are supported. Camera scanning uses the browser BarcodeDetector API and is dependent on browser support. |
| Production BOM Explosion | Work-order production explosion is single-level. Multi-level planning is handled by MRP. |
| Unit Conversion | Linear conversions such as KG/G, M/CM and L/ML are supported. Item-specific pack conversions are not included. |
| Currency | Single-currency implementation using INR. |
| Authentication Hardening | Refresh token is stored in sessionStorage. A strict CSP or httpOnly-cookie BFF is recommended for production. MFA and SSO are not implemented. |
| Analytics | Calculated on request with caching for selected metrics. A separate data warehouse is not implemented. |
| Deployment | Production deployment is not performed. Deployment configuration is provided for future use. |

---

## Project Information

**Project:** SupplySphere — Procurement, Warehouse, Production Planning & Quality Management Platform

**Assessment:** Project 15 Technical Assessment

**Implementation:** Next.js, Express, FastAPI, PostgreSQL, Redis and Docker

**Repository:** https://github.com/khushbu12121/supplysphere

All demo users, suppliers, purchase orders, inventory movements and business records are synthetic. No real customer data or production credentials are included.
# Test execution report

Run on 2026-12-04 in the local build environment (Node 22.23, Python 3.13, PostgreSQL 16.15, Redis 7, Chrome via Playwright 1.56). Raw logs: `docs/test-results/`.

| Suite | Tool | Result | Coverage |
|---|---|---|---|
| API unit + integration (real PostgreSQL + real FastAPI service) | Vitest + Supertest | **91 / 91 passed** (6 files) | 91.1% statements · 78.1% branches · 93.4% functions |
| Planning & analytics service | pytest + HTTPX (FastAPI TestClient) | **29 / 29 passed** | 98% statements |
| Web components & pages | Vitest + React Testing Library | **14 / 14 passed** | — |
| End-to-end, multi-role browser flows | Playwright (Chrome) | **6 / 6 passed** | — |
| Type checks | `tsc --noEmit` (API, web) | clean | — |
| Production build | `next build` (18 routes), `tsc` API build, compiled server/worker/migrate/seed smoke-run | OK | — |
| MRP benchmark | `python benchmark.py 1000` | 4,000 items · 8,347 planned orders · ~70–180 ms · 0 negative projections | — |
| Backup → restore drill | `pg_dump -Fc` → `pg_restore` into scratch DB → reconciliation query | 22 balances, 97 ledger rows, **0 mismatches**, append-only trigger present | — |
| API docs contract | 94 documented operations vs mounted Express routes | exact match | — |

**Total automated tests: 140, all passing.**

## What the suites prove (by assessment requirement)

### Authentication & authorization (`auth.test.ts`, 18)
Login/generic failure message, payload validation, missing/forged/expired tokens, refresh rotation, **reuse detection revokes the token family**, grace window only for racing tabs and never after logout, logout revocation, deactivated user loses access immediately, audit of logins, 8 role-denial cases (403), admin-only user management.

### Suppliers, purchasing, goods receipt, ledger (`procurement.test.ts`, 19)
Supplier validation/duplicates/search/pagination/performance; supplier-portal isolation (own supplier only; other POs and drafts → 404); multi-line PO with computed totals; invalid POs (blocked supplier, finished goods, duplicate lines, empty/negative); **approval limits and segregation of duties**; backend-enforced status transitions; PO transmission via idempotent job (retransmit dedupes); supplier acknowledgement; receipt creates lots + ledger + balance + PO status; **duplicate delivery note → 409**; **Idempotency-Key replay**; **5 concurrent identical receipts → exactly 1**; over-receipt blocked with full rollback; warehouse-scope enforcement; adjustments need reason, threshold needs admin, cannot consume reserved stock; **ledger is append-only (DB trigger)**; **CHECK constraints refuse negative stock even when the app is bypassed**; whole-store reconciliation.

### BOM, units, capstone, work-order lifecycle, traceability (`production.test.ts`, 15)
Unit conversion both ways and unknown pairs; explosion with G→KG conversion + scrap (32.96 KG for 10 frames); validation (self-reference, unit mismatch, non-positive qty, finished-good component); cost-roll-up anomaly (3,200 KG vs G); versioning + atomic activation + DB guarantee of one active version. **Capstone:** 6 concurrent work orders vs 1,000 free cells → exactly 2 reserve (804), 196 free, losers untouched, ledger = balance; all-or-nothing across components; double-click reserves once. Full lifecycle with exact consumption math and release of leftovers; over-production and wrong-state output blocked; **batch traced back to GRN, PO and supplier, and forward from lot to batch**; FIFO lot consumption; cancel returns materials; fail → reservations released → recover remaining qty; active-BOM and warehouse-scope rules.

### Quality, dispatch, integrations (`quality-dispatch.test.ts`, 15)
PASS→RELEASE with lot status sync; HOLD/FAIL need reasons, FAIL terminal, defects ≤ sample; inspector-only; scrap rejected batch with SCRAP ledger entry; **pending/on-hold/rejected batches cannot be allocated**; allocate → ship (mock carrier label) → stock issued, reservation released, ledger exact, trace shows shipment; **hold after allocation blocks shipping**; concurrent dispatches cannot over-allocate one batch; **webhook HMAC rejected/accepted/deduplicated**; dispatch state machine; CSV import all-or-nothing with row errors, idempotent upsert, dry-run; CSV export escaping + formula-injection neutralisation; EDI 850 export, ASN import → receipt, duplicate ASN blocked, malformed ASN rejected; scanner resolves item/lot/batch, unknown → 404.

### Planning integration, incidents, cross-cutting (`planning-ops.test.ts`, 21)
MRP over live data; seeded cell shortage reported; reorder points, capacity, forecast; 5 analytics endpoints; supplier ranking; **planning outage → safe 503 while transactional APIs keep working**. **Incident simulations:** stock mismatch detected + unsafe issue blocked + resolution; incorrect BOM flagged + reservation impossible; failed work order & supplier delay evidence; production backlog; flaky supplier API → FAILED job → controlled retry recovers. Health/ready/metrics; correlation IDs and JSON error contract (404, malformed JSON); pagination caps; audit queries; CSV/ASN parsers; role-specific dashboards.

### Contract (`contract.test.ts`, 3)
Every Express route is in `docs/openapi.yaml` and vice-versa.

### Planning service (pytest, 29)
Multi-level MRP with hand-computed expectations, low-level codes (incl. diamond), no-shortage case, past-due flag, circular BOM, unknown component, lot sizing, horizon; z-interpolation, ROP/SS/EOQ formula, short history rejected; forecast method selection, forced method, duplicate periods; capacity overload & lateness, unknown work center; shortage severity & open-PO coverage; HTTP: health, request-id echo, structured 422s, extra fields rejected; supplier scorecard, aging buckets, yield & FPY, fulfilment/OTIF, downtime clipping & Pareto, invalid period.

### Web (RTL, 14) and E2E (Playwright, 6)
StatusBadge semantics; DataTable rows/keyboard/empty/error-retry/sort/pagination/debounced search; confirm dialog incl. Escape; toasts; scan routing; API error formatting; PO form schema; login validation, demo-account fill and server error.
E2E: auth redirect + bad credentials; role-specific navigation & dashboards; **procure→approve→send→receive with duplicate delivery note refused** across 3 users; **make→reserve→produce→trace→QC pass/release→dispatch→ship with tracking** across 3 users; quality hold blocks allocation; operations console + scanner.

## Defects found and fixed during testing
| Found by | Defect | Fix |
|---|---|---|
| quality-dispatch tests | Shipping webhook was mounted twice; the JSON parser consumed the raw body, so valid HMAC signatures failed | Dedicated `webhookRouter` mounted before `express.json()` |
| E2E | Refresh-token reuse detection logged users out when two page loads raced | 10 s grace for *rotated* tokens only (not after logout/theft) + regression tests |
| auth test | First grace-window version also accepted family-revoked tokens | Require `replacedBy` and a live token in the family |
| E2E | Form labels wrapped selects → accessible name "Supplier Select…" | `Field` uses explicit `id`/`htmlFor` + `aria-describedby` |
| contract test | YAML generator emitted anchors that broke `/api/docs` | `aliasDuplicateObjects: false` |
| compiled-build smoke run | Generated Prisma client imported `.ts` files; Swagger path wrong under `dist/` | `importFileExtension = "js"`; path candidates |
| Doc render | Mermaid sequence diagram used `;` (statement separator) | Rewrote messages |
| E2E | Login rate-limit returned a non-JSON 429 ("Request failed (429)") | JSON error with guidance; `LOGIN_RATE_LIMIT` configurable |

## Not executed here (environment limits)
* **Docker images and `docker compose up` were not built/run** — the sandbox has no Docker daemon. Compose files were validated with `docker compose config` (base and production overlay); every image's runtime command was exercised as a plain process (compiled API, worker, migration runner, seed; uvicorn; `next start` standalone build).
* **GitHub Actions** workflows were syntax-checked, not executed (no remote, by instruction).
* Prisma's CLI `migrate dev/deploy` needs its Rust schema engine, which the sandbox could not download; migrations were applied by the Prisma-compatible runner (`scripts/migrate.ts`). On a normal machine `npx prisma migrate deploy` works against the same folder.

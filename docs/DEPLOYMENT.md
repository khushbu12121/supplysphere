# Deployment & operations (Assessments 9, 11, 14)

> **Nothing has been deployed.** This is configuration and a runbook for the owner to use later.

## Environments
| | Local | Staging | Production |
|---|---|---|---|
| How | `docker compose up --build` or dev servers | `deploy.yml` on push of tag / manual dispatch | same pipeline after manual approval |
| Config | `.env` from `.env.example` | GitHub Environment `staging` secrets/vars | GitHub Environment `production` (required reviewers) |
| Data | synthetic seed (`SEED_DEMO=true`) | synthetic seed | `SEED_DEMO=false` |
| Images | built locally | `ghcr.io/<owner>/supplysphere-{api,web,planning}:<tag>-<sha>` | same immutable images promoted from staging |

Same images, different configuration — no environment-specific builds. Secrets are only ever environment variables; the repository contains only `.env.example` placeholders.

## Target topology (single VM, e.g. 4 vCPU / 8 GB)
```
Internet ─► nginx :443 (TLS, HSTS, login rate limit, request id)
              ├─► web :3000  (127.0.0.1 only)
              └─► api :4000  (127.0.0.1 only) ─► planning :8000 (internal network)
                         ├─► postgres :5432 (internal network only, never published)
                         └─► redis :6379   (internal network only)
            worker ─► redis, postgres, supplier sandbox
```
`infra/docker-compose.prod.yml` removes host port publishing for Postgres/Redis/planning and binds web/api to localhost behind nginx.

## First-time VM setup
1. Ubuntu LTS, unattended upgrades, firewall: allow 22 (restricted to admin IPs), 80, 443.
2. Install Docker Engine + compose plugin; create `deploy` user in `docker` group.
3. `git clone` the repo to `/opt/supplysphere`; create `.env` from `.env.example` with real secrets (`openssl rand -base64 48`).
4. DNS: `A supplysphere.example → VM IP` (and `staging.`).
5. TLS: `certbot certonly --webroot -w /var/www/certbot -d supplysphere.example`, copy/symlink `fullchain.pem`/`privkey.pem` into `infra/nginx/certs/`, renewal cron + `docker compose exec nginx nginx -s reload`.
6. `docker compose --profile proxy -f docker-compose.yml -f infra/docker-compose.prod.yml up -d`.

## Controlled migrations
`infra/scripts/deploy.sh <tag>`: pull → run `migrate` one-shot (custom runner, Prisma-compatible history) → restart api/worker/web/planning → wait for `/ready` → roll back to the previous tag if not ready. Production job takes a backup before migrating. Migration rules: `GOVERNANCE.md#migration-sequencing`.

## Backup & restore
* `infra/scripts/backup.sh` — `pg_dump -Fc`, verifies the archive with `pg_restore --list`, writes a SHA-256, keeps 14. Schedule nightly via cron and copy off-host (object storage with versioning).
* `infra/scripts/restore.sh <dump> [--promote]` — verifies checksum, restores into a scratch DB `supplysphere_restore`, runs a **ledger-reconciliation integrity query**, and only with `--promote` swaps it in (API/worker stopped during the swap; old DB kept renamed).
* Restore drill evidence from the build environment is in `docs/TEST_REPORT.md` (dump → restore into scratch DB → reconciliation = 0 mismatches).
* Redis holds no authoritative data (queue state is mirrored in `JobRecord`), so it needs AOF persistence but no backup.

## Monitoring
* Liveness `/health`, readiness `/ready` (DB required; Redis/planning degraded), container `HEALTHCHECK`s on every service.
* Prometheus scrape of `/metrics` (`infra/monitoring/prometheus.yml`) — request rate/latency per route, 5xx ratio, business events.
* Alerts: `/ready` failing 2 min; 5xx > 5%; `job_failed:*` increasing; hourly synthetic call to `/api/v1/ops/incidents` alerting when `STOCK_MISMATCH` or `INCORRECT_BOM` count > 0; disk > 80%; backup age > 26 h.
* Logs: JSON to stdout, rotated by Docker (`max-size 20m × 5`), ship to Loki/ELK; correlate by `req_id`.

## Secure supplier integrations (production hardening)
* Supplier/carrier credentials as environment secrets, never in DB/code; outbound calls with timeouts, bounded retries, idempotency keys (already implemented in the mocks' contract).
* Inbound webhooks: HMAC-SHA256 signature (constant-time compare) + replay protection by `eventId`; add timestamp tolerance and IP allow-list at nginx for real carriers.
* Supplier portal users are scoped to their own supplier and only see transmitted POs.

## CI/CD (`.github/workflows`)
* `ci.yml` — API typecheck + migrations on fresh Postgres + Vitest/Supertest with coverage; pytest + benchmark; web typecheck + RTL + production build; docker compose + Playwright e2e; gitleaks secret scan, `npm audit`, `pip-audit`, Trivy FS + image scan; API docs drift check.
* `deploy.yml` — tag-triggered build & push to GHCR → staging (auto) → production (**approval gate** via GitHub Environment required reviewers), backup before migration, smoke test after.

Neither workflow has been run remotely as part of this build.

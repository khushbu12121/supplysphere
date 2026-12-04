# Git & domain governance (Assessment 10)

> Configuration and process only. Nothing in this project was committed, tagged or pushed — the owner will initialise the remote repository.

## Branching
* `main` — always releasable; deploys to staging automatically, production after approval.
* `develop` — integration branch (optional for small teams).
* Short-lived branches: `feat/<domain>-<topic>`, `fix/<domain>-<topic>`, `chore/…`, `hotfix/…` (from `main`).

## Protected branch rules (configure in GitHub → Settings → Branches / Rulesets for `main`)
| Rule | Setting |
|---|---|
| Require a pull request | yes, 1 approval minimum; **2** when CODEOWNERS for ledger/migrations are touched |
| Require review from Code Owners | yes (`.github/CODEOWNERS`) |
| Dismiss stale approvals on new commits | yes |
| Required status checks | `API · typecheck, migrations, tests`, `Planning service · pytest + benchmark`, `Web · typecheck, unit tests, build`, `End-to-end`, `Security scans`, `Docker images build` |
| Require branches up to date | yes |
| Require linear history | yes (squash merge) |
| Block force pushes & deletions | yes |
| Require signed commits | recommended |
| Restrict who can push | release managers only |

## Domain ownership
`.github/CODEOWNERS` maps code to teams: inventory-ledger (stock engine, inventory, Prisma schema & migrations), manufacturing (BOM, production), quality, procurement, logistics, planning-analytics (FastAPI), frontend, platform (CI, infra).

**Reviewed inventory/ledger changes.** Anything touching `lib/stock.ts`, `modules/inventory.ts` or `prisma/` requires an inventory-ledger owner. The PR template checklist asks for proof that reconciliation stays clean and that concurrency tests pass. Ledger rows are never edited — corrections are new adjustment entries (DB trigger enforces this).

## Commit convention
Conventional Commits with domain scopes (`.commitlintrc.json`): `feat(ledger): …`, `fix(quality): …`, `chore(deps): …`. Breaking API changes use `!` and update `docs/openapi.yaml` via `node scripts/gen-api-docs.mjs` (CI fails if the generated docs differ).

## Migration sequencing
1. Migrations are additive and forward-only: `apps/api/prisma/migrations/<UTC timestamp>_<name>/migration.sql`. Never edit an applied migration (its checksum is recorded in `_prisma_migrations`).
2. One migration per PR touching the schema; rebase and re-timestamp if another migration merged first, so order on `main` is strictly chronological.
3. **Expand → migrate → contract** for breaking changes: (a) add new column/table, deploy code writing both; (b) backfill; (c) switch reads; (d) drop old in a later release.
4. Deployment runs migrations as a one-shot job **before** new app containers start; a failing migration aborts the deploy and the old version keeps running (`infra/scripts/deploy.sh`).
5. Production deploys take a verified backup first (`deploy.yml › Backup database before migrating`).
6. Data-correcting scripts go through the same review and must keep `GET /inventory/reconcile` clean.

## Release tags
Semantic versioning, annotated tags `vMAJOR.MINOR.PATCH` on `main` (e.g. `git tag -a v1.0.0 -m "SupplySphere 1.0.0"`). Pushing a tag triggers `deploy.yml`: build & push images tagged `<tag>-<sha>` → staging → manual approval (GitHub Environment `production` with required reviewers) → production. Changelog generated from Conventional Commits.

## Suggested initial history (when the owner publishes)
```
chore: scaffold monorepo (api, web, planning)
feat(db): schema, integrity constraints, migration runner
feat(api): auth, RBAC, warehouse scope, audit
feat(procurement): suppliers, POs, approvals, goods receipt
feat(ledger): stock engine, lots, reconciliation
feat(production): BOM versions, work orders, reservations, batches
feat(quality): inspections, holds, release; feat(dispatch): allocation, shipping
feat(planning): FastAPI MRP & analytics
feat(web): enterprise UI
test: api, planning, web, e2e; docs: architecture, incidents, deployment
ci: workflows; infra: docker, nginx, backup
```

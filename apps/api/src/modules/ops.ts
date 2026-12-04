import { Router } from "express";
import { z } from "zod";
import { config } from "../config";
import { authenticate, requirePerm, warehouseScope } from "../lib/auth";
import { notFound } from "../lib/errors";
import { ah, ok, pageMeta, pageQuery, parse } from "../lib/http";
import { retryJob } from "../lib/jobs";
import { metrics } from "../lib/logger";
import { prisma } from "../lib/prisma";
import { redis } from "../lib/cache";
import { reconcile } from "../lib/stock";
import { validateBom } from "./bom";

export const healthRouter = Router();

healthRouter.get("/health", (_req, res) => res.json({ status: "ok", service: "supplysphere-api", uptimeS: Math.round(process.uptime()) }));

/** Readiness: DB required; Redis and planning are reported (degraded, not down). */
healthRouter.get(
  "/ready",
  ah(async (_req, res) => {
    const checks: Record<string, string> = {};
    try { await prisma.$queryRaw`SELECT 1`; checks.database = "ok"; } catch { checks.database = "down"; }
    const r = redis();
    try {
      checks.redis = !config.redisUrl ? "disabled" : r && (await Promise.race([r.ping(), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 1000))])) === "PONG" ? "ok" : "degraded";
    } catch { checks.redis = "degraded"; }
    try {
      const c = new AbortController(); setTimeout(() => c.abort(), 1500);
      checks.planning = (await fetch(`${config.planningUrl}/health`, { signal: c.signal })).ok ? "ok" : "degraded";
    } catch { checks.planning = "degraded"; }
    res.status(checks.database === "ok" ? 200 : 503).json({ status: checks.database === "ok" ? "ready" : "not_ready", checks });
  }),
);

healthRouter.get("/metrics", (_req, res) => res.type("text/plain").send(metrics.render()));

export const opsRouter = Router();
opsRouter.use(authenticate);

opsRouter.get(
  "/jobs",
  requirePerm("integration:write"),
  ah(async (req, res) => {
    const p = parse(pageQuery.extend({ status: z.enum(["QUEUED", "RUNNING", "COMPLETED", "FAILED"]).optional() }), req.query);
    const where = p.status ? { status: p.status } : {};
    const [rows, total] = await Promise.all([prisma.jobRecord.findMany({ where, orderBy: { createdAt: "desc" }, skip: (p.page - 1) * p.pageSize, take: p.pageSize }), prisma.jobRecord.count({ where })]);
    ok(res, rows, 200, pageMeta(p, total));
  }),
);

opsRouter.post(
  "/jobs/:id/retry",
  requirePerm("ops:manage"),
  ah(async (req, res) => {
    const j = await prisma.jobRecord.findUnique({ where: { id: req.params.id } });
    if (!j) throw notFound("Job");
    ok(res, await retryJob(j.id));
  }),
);

/**
 * Incident console (Assessment 15). Each detector returns evidence rows that point
 * to the root cause; docs/INCIDENTS.md walks through investigation + resolution.
 */
opsRouter.get(
  "/incidents",
  requirePerm("inventory:read"),
  ah(async (req, res) => {
    const scope = warehouseScope(req.user!);
    const now = new Date();
    const [recon, failedWos, activeBoms, overduePos, dupAttempts, openWos, failedJobs, staleReservations] = await Promise.all([
      reconcile(prisma),
      prisma.workOrder.findMany({ where: { ...scope, status: "FAILED" }, orderBy: { updatedAt: "desc" }, take: 20 }),
      prisma.bom.findMany({ where: { status: "ACTIVE" }, include: { lines: true, product: true } }),
      prisma.purchaseOrder.findMany({ where: { ...scope, status: { in: ["SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"] }, expectedDate: { lt: now } }, include: { supplier: true }, orderBy: { expectedDate: "asc" } }),
      prisma.auditLog.count({ where: { action: "receipt.duplicate_blocked" } }),
      prisma.workOrder.findMany({ where: { ...scope, status: { in: ["PLANNED", "MATERIALS_RESERVED", "RELEASED", "IN_PROGRESS"] } }, include: { workCenter: true } }),
      prisma.jobRecord.findMany({ where: { status: "FAILED" }, orderBy: { updatedAt: "desc" }, take: 20 }),
      prisma.workOrder.findMany({ where: { ...scope, status: "MATERIALS_RESERVED", updatedAt: { lt: new Date(now.getTime() - 3 * 86400000) } } }),
    ]);
    const bomIssues = [];
    for (const b of activeBoms) {
      const issues = await validateBom(prisma, b.productItemId, b.lines);
      if (issues.length) bomIssues.push({ bomId: b.id, product: b.product.sku, version: b.version, issues });
    }
    const wcLoad = new Map<string, { code: string; units: number; rate: number; hours: number; overdue: number }>();
    for (const w of openWos) {
      if (!w.workCenter) continue;
      const e = wcLoad.get(w.workCenter.id) ?? { code: w.workCenter.code, units: 0, rate: Number(w.workCenter.ratePerHour) * Number(w.workCenter.efficiency), hours: Number(w.workCenter.hoursPerDay), overdue: 0 };
      e.units += Math.max(0, Number(w.qtyPlanned) - Number(w.qtyProduced));
      if (w.dueDate < now) e.overdue++;
      wcLoad.set(w.workCenter.id, e);
    }
    const backlog = [...wcLoad.values()].map((e) => ({ workCenter: e.code, remainingUnits: e.units, daysOfBacklog: Math.round((e.units / e.rate / e.hours) * 10) / 10, overdueOrders: e.overdue })).filter((b) => b.daysOfBacklog > 5 || b.overdueOrders > 2);
    const mismatches = recon.filter((r) => !r.ok);
    const incidents = [
      { type: "STOCK_MISMATCH", severity: mismatches.length ? "HIGH" : "OK", count: mismatches.length, evidence: mismatches, runbook: "docs/INCIDENTS.md#1-stock-mismatch" },
      { type: "FAILED_WORK_ORDER", severity: failedWos.length ? "MEDIUM" : "OK", count: failedWos.length, evidence: failedWos.map((w) => ({ id: w.id, number: w.number, reason: w.failureReason, produced: w.qtyProduced, planned: w.qtyPlanned })), runbook: "docs/INCIDENTS.md#2-failed-work-order" },
      { type: "INCORRECT_BOM", severity: bomIssues.length ? "HIGH" : "OK", count: bomIssues.length, evidence: bomIssues, runbook: "docs/INCIDENTS.md#3-incorrect-bom" },
      { type: "SUPPLIER_DELAY", severity: overduePos.length ? "MEDIUM" : "OK", count: overduePos.length, evidence: overduePos.map((p) => ({ id: p.id, number: p.number, supplier: p.supplier.name, expectedDate: p.expectedDate, daysLate: Math.ceil((+now - +p.expectedDate) / 86400000), status: p.status })), runbook: "docs/INCIDENTS.md#4-supplier-delay" },
      { type: "DUPLICATE_RECEIPT", severity: "INFO", count: dupAttempts + (metrics.counters.get("duplicate_receipt_blocked") ?? 0), evidence: [{ note: "Duplicate GRNs are blocked by the (poId, deliveryNote) unique key and Idempotency-Key replay; count = blocked attempts" }], runbook: "docs/INCIDENTS.md#5-duplicate-goods-receipt" },
      { type: "PRODUCTION_BACKLOG", severity: backlog.length ? "MEDIUM" : "OK", count: backlog.length, evidence: backlog, runbook: "docs/INCIDENTS.md#6-production-queue-backlog" },
      { type: "FAILED_JOBS", severity: failedJobs.length ? "LOW" : "OK", count: failedJobs.length, evidence: failedJobs.map((j) => ({ id: j.id, name: j.name, attempts: j.attempts, error: j.lastError })), runbook: "docs/INCIDENTS.md#failed-background-jobs" },
      { type: "STALE_RESERVATIONS", severity: staleReservations.length ? "LOW" : "OK", count: staleReservations.length, evidence: staleReservations.map((w) => ({ id: w.id, number: w.number, since: w.updatedAt })), runbook: "docs/INCIDENTS.md#2-failed-work-order" },
    ];
    ok(res, { generatedAt: now, open: incidents.filter((i) => !["OK", "INFO"].includes(i.severity)).length, incidents });
  }),
);

export const auditRouter = Router();
auditRouter.use(authenticate, requirePerm("audit:read"));
auditRouter.get(
  "/",
  ah(async (req, res) => {
    const p = parse(pageQuery.extend({ entityType: z.string().optional(), entityId: z.string().optional(), action: z.string().optional() }), req.query);
    const where = { ...(p.entityType ? { entityType: p.entityType } : {}), ...(p.entityId ? { entityId: p.entityId } : {}), ...(p.action ? { action: { startsWith: p.action } } : {}) };
    const [rows, total] = await Promise.all([prisma.auditLog.findMany({ where, orderBy: { id: "desc" }, skip: (p.page - 1) * p.pageSize, take: p.pageSize }), prisma.auditLog.count({ where })]);
    const users = await prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.userId).filter(Boolean) as string[])] } }, select: { id: true, name: true, role: true } });
    ok(res, rows.map((r) => ({ ...r, user: users.find((u) => u.id === r.userId) ?? null })), 200, pageMeta(p, total));
  }),
);

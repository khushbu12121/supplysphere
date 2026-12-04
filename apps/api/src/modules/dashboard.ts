import { Router } from "express";
import { authenticate, warehouseScope } from "../lib/auth";
import { ah, ok } from "../lib/http";
import { prisma } from "../lib/prisma";

export const dashboardRouter = Router();
dashboardRouter.use(authenticate);

/** One endpoint, role-shaped payload: each role sees the KPIs relevant to its job. */
dashboardRouter.get(
  "/",
  ah(async (req, res) => {
    const u = req.user!;
    const scope = warehouseScope(u);
    if (u.role === "SUPPLIER") {
      const pos = await prisma.purchaseOrder.findMany({ where: { supplierId: u.supplierId ?? "none", status: { notIn: ["DRAFT", "PENDING_APPROVAL", "APPROVED"] } }, include: { lines: true }, orderBy: { expectedDate: "asc" } });
      return ok(res, {
        role: u.role,
        kpis: {
          openOrders: pos.filter((p) => ["SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"].includes(p.status)).length,
          awaitingAck: pos.filter((p) => p.status === "SENT").length,
          overdue: pos.filter((p) => ["SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"].includes(p.status) && p.expectedDate < new Date()).length,
          openValue: pos.filter((p) => ["SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"].includes(p.status)).reduce((s, p) => s + Number(p.totalAmount), 0),
        },
        upcoming: pos.filter((p) => ["SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"].includes(p.status)).slice(0, 8),
      });
    }
    const now = new Date();
    const [balances, poGroups, woGroups, batchGroups, dispatchGroups, recentLedger, overduePos, pendingApproval] = await Promise.all([
      prisma.stockBalance.findMany({ where: scope, include: { item: true } }),
      prisma.purchaseOrder.groupBy({ by: ["status"], where: scope, _count: true, _sum: { totalAmount: true } }),
      prisma.workOrder.groupBy({ by: ["status"], where: scope, _count: true }),
      prisma.productionBatch.groupBy({ by: ["status"], where: scope, _count: true, _sum: { qtyProduced: true, qtyScrapped: true } }),
      prisma.dispatchOrder.groupBy({ by: ["status"], where: scope, _count: true }),
      prisma.stockLedger.findMany({ where: { ...scope, createdAt: { gte: new Date(Date.now() - 14 * 86400000) } }, select: { type: true, qty: true, createdAt: true } }),
      prisma.purchaseOrder.count({ where: { ...scope, status: { in: ["SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"] }, expectedDate: { lt: now } } }),
      prisma.purchaseOrder.findMany({ where: { ...scope, status: "PENDING_APPROVAL" }, include: { supplier: { select: { name: true } } }, orderBy: { totalAmount: "desc" }, take: 6 }),
    ]);
    const qcQueue = await prisma.productionBatch.findMany({ where: { ...scope, status: { in: ["PENDING_QC", "PASSED", "ON_HOLD"] } }, orderBy: { producedAt: "asc" }, take: 6, include: { workOrder: { select: { number: true } } } });
    const count = (g: { status: string; _count: number }[], ...s: string[]) => g.filter((x) => s.includes(x.status)).reduce((a, x) => a + x._count, 0);
    const inventoryValue = balances.reduce((s, b) => s + Number(b.onHand) * Number(b.item.standardCost), 0);
    const belowReorder = balances.filter((b) => b.item.type !== "FINISHED" && Number(b.onHand) - Number(b.reserved) < Number(b.item.reorderPoint));
    const good = batchGroups.reduce((s, g) => s + (g.status === "REJECTED" ? 0 : Number(g._sum.qtyProduced ?? 0)), 0);
    const scrap = batchGroups.reduce((s, g) => s + Number(g._sum.qtyScrapped ?? 0) + (g.status === "REJECTED" ? Number(g._sum.qtyProduced ?? 0) : 0), 0);
    const days = Array.from({ length: 14 }, (_, i) => new Date(Date.now() - (13 - i) * 86400000).toISOString().slice(0, 10));
    const flow = days.map((d) => {
      const rows = recentLedger.filter((l) => l.createdAt.toISOString().slice(0, 10) === d);
      return { date: d.slice(5), inbound: rows.filter((r) => ["RECEIPT", "PRODUCTION_OUTPUT"].includes(r.type)).reduce((s, r) => s + Number(r.qty), 0), outbound: -rows.filter((r) => ["ISSUE", "DISPATCH", "SCRAP"].includes(r.type)).reduce((s, r) => s + Number(r.qty), 0) };
    });
    ok(res, {
      role: u.role,
      kpis: {
        inventoryValue: Math.round(inventoryValue),
        skusBelowReorder: belowReorder.length,
        openPurchaseOrders: count(poGroups, "APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"),
        pendingApprovals: count(poGroups, "PENDING_APPROVAL"),
        openPoValue: poGroups.filter((g) => ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"].includes(g.status)).reduce((s, g) => s + Number(g._sum.totalAmount ?? 0), 0),
        overduePurchaseOrders: overduePos,
        activeWorkOrders: count(woGroups, "MATERIALS_RESERVED", "RELEASED", "IN_PROGRESS"),
        plannedWorkOrders: count(woGroups, "PLANNED"),
        failedWorkOrders: count(woGroups, "FAILED"),
        batchesAwaitingQc: count(batchGroups, "PENDING_QC", "PASSED"),
        batchesOnHold: count(batchGroups, "ON_HOLD"),
        yieldPct: good + scrap ? Math.round((good / (good + scrap)) * 1000) / 10 : null,
        dispatchesOpen: count(dispatchGroups, "DRAFT", "ALLOCATED"),
        dispatchesShipped: count(dispatchGroups, "SHIPPED", "DELIVERED"),
      },
      charts: {
        workOrdersByStatus: woGroups.map((g) => ({ status: g.status, count: g._count })),
        purchaseOrdersByStatus: poGroups.map((g) => ({ status: g.status, count: g._count, value: Number(g._sum.totalAmount ?? 0) })),
        batchesByStatus: batchGroups.map((g) => ({ status: g.status, count: g._count })),
        stockFlow: flow,
      },
      lists: {
        belowReorder: belowReorder.slice(0, 8).map((b) => ({ sku: b.item.sku, name: b.item.name, available: Number(b.onHand) - Number(b.reserved), reorderPoint: Number(b.item.reorderPoint), unit: b.item.unitCode })),
        pendingApprovals: pendingApproval,
        qcQueue: qcQueue.map((b) => ({ id: b.id, batchNumber: b.batchNumber, status: b.status, qty: Number(b.qtyProduced), workOrder: b.workOrder.number, producedAt: b.producedAt })),
      },
    });
  }),
);

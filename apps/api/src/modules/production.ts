/**
 * Production workflow engine:
 * PLANNED → MATERIALS_RESERVED → RELEASED → IN_PROGRESS → COMPLETED → CLOSED
 *                    ↘ CANCELLED            ↘ FAILED (→ recover: re-plan remaining qty)
 *
 * Capstone guarantee — competing work orders for limited material:
 *   reservation is all-or-nothing per work order, uses conditional UPDATEs on StockBalance
 *   (see lib/stock.ts) and takes locks in a fixed item order to avoid deadlocks. Concurrent
 *   reservations therefore can never allocate more than is on hand.
 */
import { Request, Router } from "express";
import { z } from "zod";
import { audit } from "../lib/audit";
import { assertWarehouseAccess, authenticate, requirePerm, warehouseScope } from "../lib/auth";
import { assertTransition, conflict, notFound, unprocessable } from "../lib/errors";
import { ah, ok, pageArgs, pageMeta, pageQuery, parse } from "../lib/http";
import { metrics } from "../lib/logger";
import { D, nextNumber, Prisma, prisma, tx, Tx } from "../lib/prisma";
import { issueFifo, receiveIntoLot, tryReserve, unreserve } from "../lib/stock";
import { explode } from "./bom";
import type { WOStatus } from "../generated/prisma/enums";

export const productionRouter = Router();
productionRouter.use(authenticate, requirePerm("inventory:read"));

export const WO_TRANSITIONS: Record<WOStatus, WOStatus[]> = {
  PLANNED: ["MATERIALS_RESERVED", "CANCELLED"],
  MATERIALS_RESERVED: ["RELEASED", "PLANNED", "CANCELLED"],
  RELEASED: ["IN_PROGRESS", "CANCELLED", "FAILED"],
  IN_PROGRESS: ["COMPLETED", "FAILED"],
  COMPLETED: ["CLOSED"],
  CLOSED: [],
  CANCELLED: [],
  FAILED: [],
};

/** Lock the WO row, check the transition, return it. */
async function lockWo(t: Tx, req: Pick<Request, "user">, id: string, to: WOStatus) {
  const [row] = await t.$queryRaw<{ id: string }[]>`SELECT id FROM "WorkOrder" WHERE id = ${id} FOR UPDATE`;
  if (!row) throw notFound("Work order");
  const wo = await t.workOrder.findUniqueOrThrow({ where: { id }, include: { reservations: true } });
  assertWarehouseAccess(req.user!, wo.warehouseId);
  assertTransition("Work order", wo.status, to, WO_TRANSITIONS);
  return wo;
}

async function releaseReservations(t: Tx, woId: string) {
  const res = await t.materialReservation.findMany({ where: { workOrderId: woId, status: "ACTIVE" }, orderBy: { itemId: "asc" } });
  for (const r of res) {
    await unreserve(t, r.itemId, r.warehouseId, D(r.qtyReserved).sub(r.qtyConsumed));
    await t.materialReservation.update({ where: { id: r.id }, data: { status: r.qtyConsumed.gt(0) ? "CONSUMED" : "RELEASED" } });
  }
}

/** Material availability vs requirement for a WO (used by UI before reserving). */
export async function availability(woId: string) {
  const wo = await prisma.workOrder.findUniqueOrThrow({ where: { id: woId } });
  const { lines } = await explode(wo.bomId, wo.qtyPlanned);
  const bals = await prisma.stockBalance.findMany({ where: { warehouseId: wo.warehouseId, itemId: { in: lines.map((l) => l.itemId) } } });
  return lines.map((l) => {
    const b = bals.find((x) => x.itemId === l.itemId);
    const available = b ? D(b.onHand).sub(b.reserved) : D(0);
    return { ...l, required: Number(l.required), available: Number(available), shortage: Math.max(0, Number(l.required.sub(available))) };
  });
}

// ---------------------------------------------------------------------------- service functions
export async function reserveMaterials(req: Pick<Request, "user" | "id">, woId: string) {
  return tx(async (t) => {
    const wo = await lockWo(t, req, woId, "MATERIALS_RESERVED");
    const { lines } = await explode(wo.bomId, wo.qtyPlanned);
    const sorted = [...lines].sort((a, b) => a.itemId.localeCompare(b.itemId)); // fixed lock order → no deadlocks
    const shortages: { sku: string; required: number }[] = [];
    for (const l of sorted) {
      if (!(await tryReserve(t, l.itemId, wo.warehouseId, l.required))) shortages.push({ sku: l.sku, required: Number(l.required) });
    }
    if (shortages.length) {
      metrics.inc("reservation_rejected");
      // Throwing rolls back the partial reservations of this WO: all-or-nothing.
      throw conflict("INSUFFICIENT_MATERIAL", `Not enough free stock to reserve materials for ${wo.number}`, { shortages });
    }
    for (const l of sorted) {
      await t.materialReservation.upsert({
        where: { workOrderId_itemId: { workOrderId: wo.id, itemId: l.itemId } },
        create: { workOrderId: wo.id, itemId: l.itemId, warehouseId: wo.warehouseId, qtyRequired: l.required, qtyReserved: l.required },
        update: { qtyRequired: l.required, qtyReserved: l.required, qtyConsumed: 0, status: "ACTIVE" },
      });
    }
    await t.workOrder.update({ where: { id: wo.id }, data: { status: "MATERIALS_RESERVED", version: { increment: 1 } } });
    await audit(t, req, "wo.reserve", "WorkOrder", wo.id, { status: wo.status }, { status: "MATERIALS_RESERVED", lines: sorted.map((l) => ({ sku: l.sku, qty: l.required })) });
    metrics.inc("reservation_success");
    return t.workOrder.findUniqueOrThrow({ where: { id: wo.id }, include: { reservations: true } });
  });
}

export async function simpleTransition(req: Pick<Request, "user" | "id">, woId: string, to: WOStatus, data: Prisma.WorkOrderUpdateInput = {}) {
  return tx(async (t) => {
    const wo = await lockWo(t, req, woId, to);
    if (["CANCELLED", "FAILED", "PLANNED", "COMPLETED"].includes(to)) await releaseReservations(t, wo.id);
    const r = await t.workOrder.update({ where: { id: wo.id }, data: { status: to, version: { increment: 1 }, ...data } });
    await audit(t, req, `wo.${to.toLowerCase()}`, "WorkOrder", wo.id, { status: wo.status }, { status: to, ...data });
    return r;
  });
}

/**
 * Record production output as a traceable batch:
 *  - backflush components for (good + scrap) qty from the WO's reservations, FIFO by lot
 *  - record MaterialConsumption rows (lot → batch genealogy)
 *  - receive the finished batch into a QUARANTINE lot pending quality inspection
 */
export async function recordOutput(req: Pick<Request, "user" | "id">, woId: string, input: { qtyGood: number; qtyScrap: number; batchNumber?: string }) {
  return tx(async (t) => {
    const [row] = await t.$queryRaw<{ id: string }[]>`SELECT id FROM "WorkOrder" WHERE id = ${woId} FOR UPDATE`;
    if (!row) throw notFound("Work order");
    const wo = await t.workOrder.findUniqueOrThrow({ where: { id: woId }, include: { reservations: true } });
    assertWarehouseAccess(req.user!, wo.warehouseId);
    if (wo.status !== "IN_PROGRESS") throw conflict("INVALID_STATE_TRANSITION", `Output can only be recorded for IN_PROGRESS work orders (is ${wo.status})`);
    const totalQty = D(input.qtyGood).add(input.qtyScrap);
    if (totalQty.lte(0)) throw unprocessable("INVALID_QUANTITY", "Output quantity must be positive");
    const maxQty = D(wo.qtyPlanned).mul(1.05); // 5% over-production tolerance
    if (D(wo.qtyProduced).add(wo.qtyScrapped).add(totalQty).gt(maxQty)) throw unprocessable("OVER_PRODUCTION", `Output would exceed planned quantity ${wo.qtyPlanned} (+5% tolerance)`);

    const batchNumber = input.batchNumber || (await nextNumber(t, "BATCH"));
    if (await t.productionBatch.findUnique({ where: { batchNumber } })) throw conflict("DUPLICATE_BATCH", `Batch ${batchNumber} already exists`);
    const batch = await t.productionBatch.create({
      data: { batchNumber, workOrderId: wo.id, itemId: wo.productItemId, warehouseId: wo.warehouseId, qtyProduced: input.qtyGood > 0 ? input.qtyGood : totalQty, qtyScrapped: input.qtyScrap, status: input.qtyGood > 0 ? "PENDING_QC" : "REJECTED" },
    });

    const { lines } = await explode(wo.bomId, totalQty);
    for (const l of [...lines].sort((a, b) => a.itemId.localeCompare(b.itemId))) {
      const r = wo.reservations.find((x) => x.itemId === l.itemId && x.status === "ACTIVE");
      const left = r ? D(r.qtyReserved).sub(r.qtyConsumed) : D(0);
      // Final batch may need a hair more than the remainder due to rounding → cap at remaining reservation.
      const need = Prisma.Decimal.min(l.required, left);
      if (!r || need.lte(0) || l.required.sub(left).gt(D(l.required).mul(0.001).add(0.0001))) {
        throw unprocessable("MATERIAL_NOT_RESERVED", `${l.sku}: needs ${l.required} but only ${left} remains reserved for ${wo.number}`);
      }
      const picks = await issueFifo(t, { itemId: l.itemId, warehouseId: wo.warehouseId, qty: need, fromReserved: true, ledgerType: "ISSUE", refType: "ProductionBatch", refId: batch.id, userId: req.user!.id });
      for (const p of picks) {
        await t.materialConsumption.create({ data: { workOrderId: wo.id, batchId: batch.id, itemId: l.itemId, lotId: p.lotId, lotNumber: p.lotNumber, qty: p.qty } });
      }
      await t.materialReservation.update({ where: { id: r.id }, data: { qtyConsumed: { increment: need } } });
    }
    if (input.qtyGood > 0) {
      await receiveIntoLot(t, {
        itemId: wo.productItemId, warehouseId: wo.warehouseId, qty: input.qtyGood, lotNumber: batchNumber, status: "QUARANTINE", sourceType: "PRODUCTION_BATCH", sourceId: batch.id,
        batchId: batch.id, ledgerType: "PRODUCTION_OUTPUT", refType: "ProductionBatch", refId: batch.id, userId: req.user!.id,
      });
    }
    await t.workOrder.update({ where: { id: wo.id }, data: { qtyProduced: { increment: input.qtyGood }, qtyScrapped: { increment: input.qtyScrap }, version: { increment: 1 } } });
    await audit(t, req, "wo.output", "ProductionBatch", batch.id, undefined, { wo: wo.number, batchNumber, good: input.qtyGood, scrap: input.qtyScrap });
    metrics.inc("batch_recorded");
    return t.productionBatch.findUniqueOrThrow({ where: { id: batch.id }, include: { consumptions: true } });
  });
}

/** Full genealogy for a finished batch: batch → consumed lots → goods receipts → PO → supplier, plus dispatches. */
export async function batchTrace(batchId: string) {
  const batch = await prisma.productionBatch.findUnique({
    where: { id: batchId },
    include: { workOrder: { include: { bom: true } }, consumptions: true, inspections: { orderBy: { createdAt: "asc" } }, dispatchLines: { include: { dispatch: true } } },
  });
  if (!batch) throw notFound("Batch");
  const lots = await prisma.stockLot.findMany({ where: { id: { in: batch.consumptions.map((c) => c.lotId) } } });
  const receipts = await prisma.goodsReceipt.findMany({ where: { id: { in: lots.filter((l) => l.sourceType === "GOODS_RECEIPT").map((l) => l.sourceId) } }, include: { po: { include: { supplier: { select: { code: true, name: true } } } } } });
  const items = await prisma.item.findMany({ where: { id: { in: [batch.itemId, ...batch.consumptions.map((c) => c.itemId)] } }, select: { id: true, sku: true, name: true, unitCode: true } });
  return {
    batch: { ...batch, item: items.find((i) => i.id === batch.itemId) },
    materials: batch.consumptions.map((c) => {
      const lot = lots.find((l) => l.id === c.lotId);
      const rc = receipts.find((r) => r.id === lot?.sourceId);
      return {
        item: items.find((i) => i.id === c.itemId), lotNumber: c.lotNumber, qty: c.qty, lotSource: lot?.sourceType,
        goodsReceipt: rc?.number ?? null, purchaseOrder: rc?.po.number ?? null, supplier: rc?.po.supplier ?? null, receivedAt: rc?.receivedAt ?? lot?.receivedAt,
      };
    }),
    dispatches: batch.dispatchLines.map((d) => ({ number: d.dispatch.number, customer: d.dispatch.customerName, qty: d.qty, status: d.dispatch.status })),
  };
}

// ---------------------------------------------------------------------------- routes
const woQuery = pageQuery.extend({ status: z.string().optional() });

productionRouter.get(
  "/",
  ah(async (req, res) => {
    const p = parse(woQuery, req.query);
    const where = {
      ...warehouseScope(req.user!),
      ...(p.status ? { status: { in: p.status.split(",") as WOStatus[] } } : {}),
      ...(p.q ? { number: { contains: p.q, mode: "insensitive" as const } } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.workOrder.findMany({ where, ...pageArgs(p, ["number", "dueDate", "priority", "createdAt", "status"]), include: { bom: { include: { product: { select: { sku: true, name: true, unitCode: true } } } }, workCenter: { select: { code: true, name: true } }, _count: { select: { batches: true } } } }),
      prisma.workOrder.count({ where }),
    ]);
    ok(res, rows, 200, pageMeta(p, total));
  }),
);

/** Production queue/backlog per work center: open load (hours) vs daily capacity. */
productionRouter.get(
  "/queue",
  ah(async (req, res) => {
    const open = await prisma.workOrder.findMany({ where: { ...warehouseScope(req.user!), status: { in: ["PLANNED", "MATERIALS_RESERVED", "RELEASED", "IN_PROGRESS"] } }, include: { workCenter: true }, orderBy: [{ priority: "asc" }, { dueDate: "asc" }] });
    const wcs = await prisma.workCenter.findMany();
    const now = Date.now();
    const out = wcs.map((wc) => {
      const mine = open.filter((w) => w.workCenterId === wc.id);
      const remainingUnits = mine.reduce((s, w) => s + Math.max(0, Number(w.qtyPlanned) - Number(w.qtyProduced)), 0);
      const effRate = Number(wc.ratePerHour) * Number(wc.efficiency);
      const loadHours = effRate ? remainingUnits / effRate : 0;
      const capacityHoursPerDay = Number(wc.hoursPerDay);
      const daysOfBacklog = capacityHoursPerDay ? loadHours / capacityHoursPerDay : 0;
      const overdue = mine.filter((w) => +w.dueDate < now).length;
      return { workCenter: { id: wc.id, code: wc.code, name: wc.name }, openOrders: mine.length, overdue, remainingUnits, loadHours: Math.round(loadHours * 10) / 10, capacityHoursPerDay, daysOfBacklog: Math.round(daysOfBacklog * 10) / 10, status: daysOfBacklog > 5 || overdue > 2 ? "BACKLOG" : daysOfBacklog > 3 ? "WATCH" : "OK", orders: mine.map((w) => ({ id: w.id, number: w.number, status: w.status, priority: w.priority, dueDate: w.dueDate, remaining: Number(w.qtyPlanned) - Number(w.qtyProduced) })) };
    });
    ok(res, { unassigned: open.filter((w) => !w.workCenterId).length, workCenters: out });
  }),
);

productionRouter.get(
  "/:id",
  ah(async (req, res) => {
    const wo = await prisma.workOrder.findUnique({
      where: { id: req.params.id },
      include: { bom: { include: { product: true, lines: { include: { component: true } } } }, workCenter: true, reservations: true, batches: { include: { inspections: true }, orderBy: { producedAt: "asc" } } },
    });
    if (!wo) throw notFound("Work order");
    assertWarehouseAccess(req.user!, wo.warehouseId);
    const items = await prisma.item.findMany({ where: { id: { in: wo.reservations.map((r) => r.itemId) } }, select: { id: true, sku: true, name: true, unitCode: true } });
    ok(res, { ...wo, reservations: wo.reservations.map((r) => ({ ...r, item: items.find((i) => i.id === r.itemId) })), availability: await availability(wo.id) });
  }),
);

productionRouter.post(
  "/",
  requirePerm("wo:plan"),
  ah(async (req, res) => {
    const b = parse(
      z.object({
        productItemId: z.string().min(1),
        bomId: z.string().optional(),
        warehouseId: z.string().min(1),
        workCenterId: z.string().optional(),
        qtyPlanned: z.number().positive().max(1_000_000),
        dueDate: z.coerce.date(),
        priority: z.number().int().min(1).max(5).default(3),
      }),
      req.body,
    );
    assertWarehouseAccess(req.user!, b.warehouseId);
    const bom = b.bomId ? await prisma.bom.findUnique({ where: { id: b.bomId } }) : await prisma.bom.findFirst({ where: { productItemId: b.productItemId, status: "ACTIVE" } });
    if (!bom) throw unprocessable("NO_ACTIVE_BOM", "Product has no active BOM");
    if (bom.productItemId !== b.productItemId) throw unprocessable("BOM_MISMATCH", "BOM belongs to a different product");
    if (bom.status !== "ACTIVE") throw unprocessable("BOM_NOT_ACTIVE", `BOM v${bom.version} is ${bom.status}`);
    const wo = await tx(async (t) => {
      const wo = await t.workOrder.create({ data: { number: await nextNumber(t, "WO"), productItemId: b.productItemId, bomId: bom.id, warehouseId: b.warehouseId, workCenterId: b.workCenterId, qtyPlanned: b.qtyPlanned, dueDate: b.dueDate, priority: b.priority, createdById: req.user!.id } });
      await audit(t, req, "wo.create", "WorkOrder", wo.id, undefined, { number: wo.number, qty: b.qtyPlanned, bomVersion: bom.version });
      return wo;
    });
    ok(res, wo, 201);
  }),
);

productionRouter.post("/:id/reserve", requirePerm("wo:plan"), ah(async (req, res) => ok(res, await reserveMaterials(req, req.params.id))));
productionRouter.post("/:id/unreserve", requirePerm("wo:plan"), ah(async (req, res) => ok(res, await simpleTransition(req, req.params.id, "PLANNED"))));
productionRouter.post("/:id/release", requirePerm("wo:plan"), ah(async (req, res) => ok(res, await simpleTransition(req, req.params.id, "RELEASED"))));
productionRouter.post("/:id/start", requirePerm("wo:execute"), ah(async (req, res) => ok(res, await simpleTransition(req, req.params.id, "IN_PROGRESS", { startedAt: new Date() }))));
productionRouter.post("/:id/cancel", requirePerm("wo:plan"), ah(async (req, res) => ok(res, await simpleTransition(req, req.params.id, "CANCELLED"))));
productionRouter.post(
  "/:id/complete",
  requirePerm("wo:execute"),
  ah(async (req, res) => {
    const wo = await prisma.workOrder.findUnique({ where: { id: req.params.id } });
    if (!wo) throw notFound("Work order");
    if (D(wo.qtyProduced).lte(0)) throw unprocessable("NO_OUTPUT", "Record at least one batch before completing");
    ok(res, await simpleTransition(req, req.params.id, "COMPLETED", { completedAt: new Date() }));
  }),
);
productionRouter.post("/:id/close", requirePerm("wo:plan"), ah(async (req, res) => ok(res, await simpleTransition(req, req.params.id, "CLOSED"))));
productionRouter.post(
  "/:id/fail",
  requirePerm("wo:execute"),
  ah(async (req, res) => {
    const { reason } = parse(z.object({ reason: z.string().trim().min(5).max(300) }), req.body);
    metrics.inc("wo_failed");
    ok(res, await simpleTransition(req, req.params.id, "FAILED", { failureReason: reason }));
  }),
);

/** Incident recovery: re-plan the unproduced remainder of a FAILED work order. */
productionRouter.post(
  "/:id/recover",
  requirePerm("wo:plan"),
  ah(async (req, res) => {
    const wo = await prisma.workOrder.findUnique({ where: { id: req.params.id } });
    if (!wo) throw notFound("Work order");
    if (wo.status !== "FAILED") throw conflict("INVALID_STATE_TRANSITION", "Only FAILED work orders can be recovered");
    const remaining = D(wo.qtyPlanned).sub(wo.qtyProduced);
    if (remaining.lte(0)) throw unprocessable("NOTHING_TO_RECOVER", "Failed work order had no remaining quantity");
    const bom = await prisma.bom.findFirst({ where: { productItemId: wo.productItemId, status: "ACTIVE" } });
    if (!bom) throw unprocessable("NO_ACTIVE_BOM", "Product has no active BOM");
    const next = await tx(async (t) => {
      const n = await t.workOrder.create({ data: { number: await nextNumber(t, "WO"), productItemId: wo.productItemId, bomId: bom.id, warehouseId: wo.warehouseId, workCenterId: wo.workCenterId, qtyPlanned: remaining, dueDate: wo.dueDate, priority: Math.max(1, wo.priority - 1), createdById: req.user!.id } });
      await audit(t, req, "wo.recover", "WorkOrder", wo.id, undefined, { replacement: n.number, qty: remaining });
      return n;
    });
    ok(res, next, 201);
  }),
);

productionRouter.post(
  "/:id/output",
  requirePerm("wo:execute"),
  ah(async (req, res) => {
    const b = parse(z.object({ qtyGood: z.number().min(0).max(1_000_000), qtyScrap: z.number().min(0).max(1_000_000).default(0), batchNumber: z.string().trim().max(40).optional() }), req.body);
    ok(res, await recordOutput(req, req.params.id, b), 201);
  }),
);

export const batchesRouter = Router();
batchesRouter.use(authenticate, requirePerm("inventory:read"));
batchesRouter.get(
  "/",
  ah(async (req, res) => {
    const p = parse(pageQuery.extend({ status: z.string().optional() }), req.query);
    const where = { ...warehouseScope(req.user!), ...(p.status ? { status: { in: p.status.split(",") as never[] } } : {}), ...(p.q ? { batchNumber: { contains: p.q, mode: "insensitive" as const } } : {}) };
    const [rows, total] = await Promise.all([
      prisma.productionBatch.findMany({ where, skip: (p.page - 1) * p.pageSize, take: p.pageSize, orderBy: { producedAt: "desc" }, include: { workOrder: { select: { number: true } }, inspections: { orderBy: { createdAt: "desc" }, take: 1 } } }),
      prisma.productionBatch.count({ where }),
    ]);
    const items = await prisma.item.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.itemId))] } }, select: { id: true, sku: true, name: true } });
    const lots = await prisma.stockLot.findMany({ where: { batchId: { in: rows.map((r) => r.id) } } });
    ok(res, rows.map((r) => ({ ...r, item: items.find((i) => i.id === r.itemId), qtyRemaining: Number(lots.find((l) => l.batchId === r.id)?.qtyRemaining ?? 0) })), 200, pageMeta(p, total));
  }),
);
batchesRouter.get("/:id/trace", ah(async (req, res) => ok(res, await batchTrace(req.params.id))));

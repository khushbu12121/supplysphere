import { Request, Router } from "express";
import { z } from "zod";
import { audit } from "../lib/audit";
import { assertWarehouseAccess, authenticate, requirePerm, warehouseScope } from "../lib/auth";
import { assertTransition, conflict, notFound, unprocessable } from "../lib/errors";
import { ah, ok, pageMeta, pageQuery, parse } from "../lib/http";
import { idempotent } from "../lib/idempotency";
import { metrics } from "../lib/logger";
import { D, nextNumber, Prisma, prisma, tx, Tx } from "../lib/prisma";
import { issueFromLot, tryReserve, unreserve } from "../lib/stock";
import { shippingProvider, withRetry } from "../lib/adapters";
import type { DispatchStatus } from "../generated/prisma/enums";

export const dispatchRouter = Router();
dispatchRouter.use(authenticate, requirePerm("inventory:read"));

export const DISPATCH_TRANSITIONS: Record<DispatchStatus, DispatchStatus[]> = {
  DRAFT: ["ALLOCATED", "CANCELLED"],
  ALLOCATED: ["SHIPPED", "CANCELLED"],
  SHIPPED: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

/** Dispatch readiness rule: only RELEASED batches in AVAILABLE lots can ship. */
async function assertDispatchable(t: Tx, batchId: string) {
  const batch = await t.productionBatch.findUnique({ where: { id: batchId } });
  if (!batch) throw notFound("Batch");
  if (batch.status !== "RELEASED") {
    metrics.inc("dispatch_blocked_quality");
    throw conflict("QUALITY_HOLD", `Batch ${batch.batchNumber} is ${batch.status}; only quality-RELEASED batches can be dispatched`, { batchNumber: batch.batchNumber, status: batch.status });
  }
  const [lot] = await t.$queryRaw<{ id: string; qtyRemaining: Prisma.Decimal; status: string; itemId: string; warehouseId: string }[]>`
    SELECT id, "qtyRemaining", status, "itemId", "warehouseId" FROM "StockLot" WHERE "batchId" = ${batchId} FOR UPDATE`;
  if (!lot || lot.status !== "AVAILABLE") throw conflict("QUALITY_HOLD", `Batch ${batch.batchNumber} stock is not available`);
  return { batch, lot };
}

dispatchRouter.get(
  "/",
  ah(async (req, res) => {
    const p = parse(pageQuery.extend({ status: z.string().optional() }), req.query);
    const where = { ...warehouseScope(req.user!), ...(p.status ? { status: { in: p.status.split(",") as DispatchStatus[] } } : {}), ...(p.q ? { OR: [{ number: { contains: p.q, mode: "insensitive" as const } }, { customerName: { contains: p.q, mode: "insensitive" as const } }] } : {}) };
    const [rows, total] = await Promise.all([
      prisma.dispatchOrder.findMany({ where, skip: (p.page - 1) * p.pageSize, take: p.pageSize, orderBy: { createdAt: p.order }, include: { lines: { include: { batch: { select: { batchNumber: true, status: true } } } }, shipments: true } }),
      prisma.dispatchOrder.count({ where }),
    ]);
    ok(res, rows, 200, pageMeta(p, total));
  }),
);

/** Finished goods ready for dispatch (RELEASED batches with remaining unallocated qty). */
dispatchRouter.get(
  "/available-stock",
  ah(async (req, res) => {
    const lots = await prisma.stockLot.findMany({ where: { ...warehouseScope(req.user!), status: "AVAILABLE", batchId: { not: null }, qtyRemaining: { gt: 0 } }, orderBy: { receivedAt: "asc" } });
    const allocated = await prisma.dispatchLine.groupBy({ by: ["batchId"], where: { dispatch: { status: "ALLOCATED" } }, _sum: { qty: true } });
    const items = await prisma.item.findMany({ where: { id: { in: [...new Set(lots.map((l) => l.itemId))] } }, select: { id: true, sku: true, name: true, unitCode: true } });
    ok(res, lots.map((l) => {
      const a = Number(allocated.find((x) => x.batchId === l.batchId)?._sum.qty ?? 0);
      return { batchId: l.batchId, batchNumber: l.lotNumber, item: items.find((i) => i.id === l.itemId), warehouseId: l.warehouseId, qtyRemaining: Number(l.qtyRemaining), allocated: a, free: Number(l.qtyRemaining) - a, ageDays: Math.floor((Date.now() - +l.receivedAt) / 86400000) };
    }).filter((x) => x.free > 0));
  }),
);

dispatchRouter.get(
  "/:id",
  ah(async (req, res) => {
    const d = await prisma.dispatchOrder.findUnique({ where: { id: req.params.id }, include: { lines: { include: { batch: true } }, shipments: true } });
    if (!d) throw notFound("Dispatch order");
    assertWarehouseAccess(req.user!, d.warehouseId);
    ok(res, d);
  }),
);

dispatchRouter.post(
  "/",
  requirePerm("dispatch:write"),
  idempotent(false),
  ah(async (req, res) => {
    const b = parse(
      z.object({
        customerName: z.string().trim().min(2).max(120),
        shipToAddress: z.string().trim().min(5).max(300),
        warehouseId: z.string().min(1),
        requestedDate: z.coerce.date(),
        lines: z.array(z.object({ batchId: z.string().min(1), qty: z.number().positive().max(1_000_000) })).min(1).max(50),
      }),
      req.body,
    );
    assertWarehouseAccess(req.user!, b.warehouseId);
    const batches = await prisma.productionBatch.findMany({ where: { id: { in: b.lines.map((l) => l.batchId) } } });
    for (const l of b.lines) {
      const bt = batches.find((x) => x.id === l.batchId);
      if (!bt) throw notFound(`Batch ${l.batchId}`);
      if (bt.warehouseId !== b.warehouseId) throw unprocessable("WRONG_WAREHOUSE", `Batch ${bt.batchNumber} is stored in another warehouse`);
    }
    const d = await tx(async (t) => {
      const d = await t.dispatchOrder.create({
        data: { number: await nextNumber(t, "DSP"), customerName: b.customerName, shipToAddress: b.shipToAddress, warehouseId: b.warehouseId, requestedDate: b.requestedDate, createdById: req.user!.id, idempotencyKey: req.header("Idempotency-Key") ?? undefined, lines: { create: b.lines.map((l) => ({ batchId: l.batchId, qty: l.qty, itemId: batches.find((x) => x.id === l.batchId)!.itemId })) } },
        include: { lines: true },
      });
      await audit(t, req, "dispatch.create", "DispatchOrder", d.id, undefined, { number: d.number });
      return d;
    });
    ok(res, d, 201);
  }),
);

async function lockDispatch(t: Tx, req: Request, id: string, to: DispatchStatus) {
  const [row] = await t.$queryRaw<{ id: string }[]>`SELECT id FROM "DispatchOrder" WHERE id = ${id} FOR UPDATE`;
  if (!row) throw notFound("Dispatch order");
  const d = await t.dispatchOrder.findUniqueOrThrow({ where: { id }, include: { lines: true } });
  assertWarehouseAccess(req.user!, d.warehouseId);
  assertTransition("Dispatch order", d.status, to, DISPATCH_TRANSITIONS);
  return d;
}

/** Allocation: lot-level availability check (minus other open allocations) + balance reservation. */
dispatchRouter.post(
  "/:id/allocate",
  requirePerm("dispatch:write"),
  ah(async (req, res) => {
    const out = await tx(async (t) => {
      const d = await lockDispatch(t, req, req.params.id, "ALLOCATED");
      for (const l of [...d.lines].sort((a, b) => a.batchId.localeCompare(b.batchId))) {
        const { batch, lot } = await assertDispatchable(t, l.batchId);
        const agg = await t.dispatchLine.aggregate({ where: { batchId: l.batchId, dispatch: { status: "ALLOCATED" } }, _sum: { qty: true } });
        const free = D(lot.qtyRemaining).sub(agg._sum.qty ?? 0);
        if (free.lt(l.qty)) throw conflict("INSUFFICIENT_STOCK", `Batch ${batch.batchNumber}: only ${free} free for dispatch, requested ${l.qty}`);
        if (!(await tryReserve(t, lot.itemId, lot.warehouseId, l.qty))) throw conflict("INSUFFICIENT_STOCK", `Not enough unreserved finished stock for ${batch.batchNumber}`);
      }
      const r = await t.dispatchOrder.update({ where: { id: d.id }, data: { status: "ALLOCATED" } });
      await audit(t, req, "dispatch.allocate", "DispatchOrder", d.id, { status: d.status }, { status: "ALLOCATED" });
      return r;
    });
    ok(res, out);
  }),
);

/**
 * Ship: 1) book carrier label via the (mock) shipping provider — idempotent on dispatch id,
 * so a retry after a DB failure reuses the same label; 2) in one transaction re-check
 * quality status, issue stock from the batch lots and record the shipment.
 */
dispatchRouter.post(
  "/:id/ship",
  requirePerm("dispatch:write"),
  ah(async (req, res) => {
    const { carrier } = parse(z.object({ carrier: z.enum(["SANDBOX-EXPRESS", "SANDBOX-FREIGHT"]).default("SANDBOX-EXPRESS") }), req.body);
    const d0 = await prisma.dispatchOrder.findUnique({ where: { id: req.params.id }, include: { lines: true } });
    if (!d0) throw notFound("Dispatch order");
    assertWarehouseAccess(req.user!, d0.warehouseId);
    assertTransition("Dispatch order", d0.status, "SHIPPED", DISPATCH_TRANSITIONS);
    // Fail fast (before booking a label) if any batch was put on hold after allocation.
    await tx(async (t) => { for (const l of d0.lines) await assertDispatchable(t, l.batchId); });
    const label = await withRetry(() => shippingProvider.createShipment({ reference: d0.number, carrier, weightKg: d0.lines.reduce((s, l) => s + Number(l.qty), 0) * 0.5, to: d0.shipToAddress, idempotencyKey: `dsp-${d0.id}` }));
    const out = await tx(async (t) => {
      const d = await lockDispatch(t, req, d0.id, "SHIPPED");
      for (const l of d.lines) {
        const { lot } = await assertDispatchable(t, l.batchId);
        await issueFromLot(t, { lotId: lot.id, qty: l.qty, fromReserved: true, ledgerType: "DISPATCH", refType: "DispatchOrder", refId: d.id, userId: req.user!.id });
      }
      await t.shipment.create({ data: { dispatchId: d.id, carrier, trackingNumber: label.trackingNumber, labelRef: label.labelRef, status: "LABEL_CREATED", events: [{ status: "LABEL_CREATED", at: new Date().toISOString() }], mocked: true } });
      const r = await t.dispatchOrder.update({ where: { id: d.id }, data: { status: "SHIPPED", shippedAt: new Date(), carrier, trackingNumber: label.trackingNumber } });
      await audit(t, req, "dispatch.ship", "DispatchOrder", d.id, { status: d.status }, { status: "SHIPPED", trackingNumber: label.trackingNumber });
      return r;
    });
    metrics.inc("dispatch_shipped");
    ok(res, { ...out, label: { ...label, mocked: true } });
  }),
);

dispatchRouter.post(
  "/:id/cancel",
  requirePerm("dispatch:write"),
  ah(async (req, res) => {
    const out = await tx(async (t) => {
      const d = await lockDispatch(t, req, req.params.id, "CANCELLED");
      if (d.status === "ALLOCATED") {
        for (const l of d.lines) {
          const lot = await t.stockLot.findUniqueOrThrow({ where: { batchId: l.batchId } });
          await unreserve(t, lot.itemId, lot.warehouseId, l.qty);
        }
      }
      const r = await t.dispatchOrder.update({ where: { id: d.id }, data: { status: "CANCELLED" } });
      await audit(t, req, "dispatch.cancel", "DispatchOrder", d.id, { status: d.status }, { status: "CANCELLED" });
      return r;
    });
    ok(res, out);
  }),
);

export async function markDelivered(dispatchId: string, at = new Date(), req: Pick<Request, "user" | "id"> | null = null) {
  return tx(async (t) => {
    const d = await t.dispatchOrder.findUnique({ where: { id: dispatchId } });
    if (!d) throw notFound("Dispatch order");
    if (d.status === "DELIVERED") return d; // idempotent
    assertTransition("Dispatch order", d.status, "DELIVERED", DISPATCH_TRANSITIONS);
    const r = await t.dispatchOrder.update({ where: { id: d.id }, data: { status: "DELIVERED", deliveredAt: at } });
    await t.shipment.updateMany({ where: { dispatchId: d.id }, data: { status: "DELIVERED" } });
    await audit(t, req, "dispatch.deliver", "DispatchOrder", d.id, { status: d.status }, { status: "DELIVERED" });
    return r;
  });
}

dispatchRouter.post("/:id/deliver", requirePerm("dispatch:write"), ah(async (req, res) => ok(res, await markDelivered(req.params.id, new Date(), req))));

dispatchRouter.get(
  "/:id/tracking",
  ah(async (req, res) => {
    const s = await prisma.shipment.findFirst({ where: { dispatchId: req.params.id } });
    if (!s) throw notFound("Shipment");
    ok(res, { ...shippingProvider.track(s.trackingNumber, s.createdAt), carrier: s.carrier, mocked: true });
  }),
);

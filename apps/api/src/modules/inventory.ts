import { Router } from "express";
import { z } from "zod";
import { config } from "../config";
import { audit } from "../lib/audit";
import { assertWarehouseAccess, authenticate, requirePerm, warehouseScope } from "../lib/auth";
import { forbidden, notFound, unprocessable } from "../lib/errors";
import { ah, ok, pageMeta, pageQuery, parse } from "../lib/http";
import { nextNumber, prisma, tx } from "../lib/prisma";
import { issueFifo, receiveIntoLot, reconcile } from "../lib/stock";

export const inventoryRouter = Router();
inventoryRouter.use(authenticate, requirePerm("inventory:read"));

inventoryRouter.get(
  "/balances",
  ah(async (req, res) => {
    const p = parse(pageQuery.extend({ warehouseId: z.string().optional(), type: z.enum(["RAW", "SEMI_FINISHED", "FINISHED"]).optional(), belowReorder: z.coerce.boolean().optional() }), req.query);
    if (p.warehouseId) assertWarehouseAccess(req.user!, p.warehouseId);
    const where = {
      ...warehouseScope(req.user!),
      ...(p.warehouseId ? { warehouseId: p.warehouseId } : {}),
      item: {
        ...(p.type ? { type: p.type } : {}),
        ...(p.q ? { OR: [{ sku: { contains: p.q, mode: "insensitive" as const } }, { name: { contains: p.q, mode: "insensitive" as const } }] } : {}),
      },
    };
    const rows = await prisma.stockBalance.findMany({ where, include: { item: true, warehouse: { select: { code: true, name: true } } }, orderBy: { item: { sku: "asc" } } });
    let out = rows.map((b) => ({
      ...b,
      available: Number(b.onHand) - Number(b.reserved),
      value: Number(b.onHand) * Number(b.item.standardCost),
      belowReorder: Number(b.onHand) - Number(b.reserved) < Number(b.item.reorderPoint),
    }));
    if (p.belowReorder) out = out.filter((b) => b.belowReorder);
    const total = out.length;
    ok(res, out.slice((p.page - 1) * p.pageSize, p.page * p.pageSize), 200, pageMeta(p, total));
  }),
);

inventoryRouter.get(
  "/ledger",
  ah(async (req, res) => {
    const p = parse(pageQuery.extend({ itemId: z.string().optional(), warehouseId: z.string().optional(), type: z.string().optional(), refId: z.string().optional() }), req.query);
    const where = {
      ...warehouseScope(req.user!),
      ...(p.itemId ? { itemId: p.itemId } : {}),
      ...(p.warehouseId ? { warehouseId: p.warehouseId } : {}),
      ...(p.refId ? { refId: p.refId } : {}),
      ...(p.type ? { type: p.type as never } : {}),
    };
    const [rows, total] = await Promise.all([prisma.stockLedger.findMany({ where, skip: (p.page - 1) * p.pageSize, take: p.pageSize, orderBy: { id: "desc" } }), prisma.stockLedger.count({ where })]);
    const items = await prisma.item.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.itemId))] } }, select: { id: true, sku: true, name: true, unitCode: true } });
    const whs = await prisma.warehouse.findMany({ select: { id: true, code: true } });
    ok(res, rows.map((r) => ({ ...r, item: items.find((i) => i.id === r.itemId), warehouse: whs.find((w) => w.id === r.warehouseId)?.code })), 200, pageMeta(p, total));
  }),
);

inventoryRouter.get(
  "/lots",
  ah(async (req, res) => {
    const p = parse(pageQuery.extend({ itemId: z.string().optional(), status: z.enum(["AVAILABLE", "QUARANTINE", "REJECTED"]).optional(), includeEmpty: z.coerce.boolean().default(false) }), req.query);
    const where = {
      ...warehouseScope(req.user!),
      ...(p.itemId ? { itemId: p.itemId } : {}),
      ...(p.status ? { status: p.status } : {}),
      ...(p.includeEmpty ? {} : { qtyRemaining: { gt: 0 } }),
      ...(p.q ? { lotNumber: { contains: p.q, mode: "insensitive" as const } } : {}),
    };
    const [rows, total] = await Promise.all([prisma.stockLot.findMany({ where, skip: (p.page - 1) * p.pageSize, take: p.pageSize, orderBy: { receivedAt: "asc" } }), prisma.stockLot.count({ where })]);
    const items = await prisma.item.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.itemId))] } }, select: { id: true, sku: true, name: true, unitCode: true } });
    ok(res, rows.map((r) => ({ ...r, item: items.find((i) => i.id === r.itemId), ageDays: Math.floor((Date.now() - +r.receivedAt) / 86400000) })), 200, pageMeta(p, total));
  }),
);

/** Auditable stock adjustment. Large adjustments need ADMIN (approval threshold). */
inventoryRouter.post(
  "/adjustments",
  requirePerm("inventory:adjust"),
  ah(async (req, res) => {
    const b = parse(
      z.object({
        itemId: z.string().min(1),
        warehouseId: z.string().min(1),
        qtyDelta: z.number().refine((v) => v !== 0, "qtyDelta cannot be zero"),
        reasonCode: z.enum(["CYCLE_COUNT", "DAMAGE", "EXPIRY", "FOUND", "CORRECTION"]),
        note: z.string().trim().min(5, "Explain the adjustment (min 5 chars)").max(300),
      }),
      req.body,
    );
    assertWarehouseAccess(req.user!, b.warehouseId);
    if (Math.abs(b.qtyDelta) > config.adjustmentApprovalThreshold && req.user!.role !== "ADMIN") {
      throw forbidden(`Adjustments larger than ${config.adjustmentApprovalThreshold} units require an administrator`);
    }
    const item = await prisma.item.findUnique({ where: { id: b.itemId } });
    if (!item) throw notFound("Item");
    const result = await tx(async (t) => {
      const ref = await nextNumber(t, "ADJ");
      const reason = `${b.reasonCode}: ${b.note}`;
      if (b.qtyDelta > 0) {
        await receiveIntoLot(t, { itemId: b.itemId, warehouseId: b.warehouseId, qty: b.qtyDelta, lotNumber: ref, sourceType: "ADJUSTMENT", sourceId: ref, ledgerType: "ADJUSTMENT", refType: "Adjustment", refId: ref, userId: req.user!.id, reason });
      } else {
        await issueFifo(t, { itemId: b.itemId, warehouseId: b.warehouseId, qty: -b.qtyDelta, fromReserved: false, ledgerType: "ADJUSTMENT", refType: "Adjustment", refId: ref, userId: req.user!.id, reason });
      }
      const bal = await t.stockBalance.findUniqueOrThrow({ where: { itemId_warehouseId: { itemId: b.itemId, warehouseId: b.warehouseId } } });
      await audit(t, req, "stock.adjust", "StockBalance", bal.id, undefined, { ref, sku: item.sku, qtyDelta: b.qtyDelta, reason });
      return { reference: ref, balance: bal };
    });
    ok(res, result, 201);
  }),
);

inventoryRouter.get(
  "/reconcile",
  ah(async (req, res) => {
    const rows = await reconcile(prisma, typeof req.query.itemId === "string" ? req.query.itemId : undefined);
    const scoped = req.user!.warehouseIds === null ? rows : rows.filter((r) => req.user!.warehouseIds!.includes(r.warehouseId));
    ok(res, { checkedAt: new Date(), balances: scoped.length, mismatches: scoped.filter((r) => !r.ok), allOk: scoped.every((r) => r.ok), rows: scoped });
  }),
);

/** Material traceability, forward: which batches/dispatches consumed a raw-material lot. */
inventoryRouter.get(
  "/lots/:id/trace",
  ah(async (req, res) => {
    const lot = await prisma.stockLot.findUnique({ where: { id: req.params.id } });
    if (!lot) throw notFound("Lot");
    assertWarehouseAccess(req.user!, lot.warehouseId);
    const consumptions = await prisma.materialConsumption.findMany({ where: { lotId: lot.id }, include: { batch: { include: { dispatchLines: { include: { dispatch: true } } } }, workOrder: { select: { number: true } } } });
    const receipt = lot.sourceType === "GOODS_RECEIPT" ? await prisma.goodsReceipt.findUnique({ where: { id: lot.sourceId }, include: { po: { include: { supplier: true } } } }) : null;
    const ledger = await prisma.stockLedger.findMany({ where: { lotId: lot.id }, orderBy: { id: "asc" } });
    if (!lot) throw unprocessable("NO_LOT", "lot");
    ok(res, { lot, receipt, consumptions, ledger });
  }),
);

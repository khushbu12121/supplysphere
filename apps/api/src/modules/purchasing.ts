import { Router, Request } from "express";
import { z } from "zod";
import { audit } from "../lib/audit";
import { assertWarehouseAccess, authenticate, requirePerm, warehouseScope } from "../lib/auth";
import { assertTransition, conflict, forbidden, notFound, unprocessable } from "../lib/errors";
import { ah, ok, pageArgs, pageMeta, pageQuery, parse } from "../lib/http";
import { idempotent } from "../lib/idempotency";
import { enqueue } from "../lib/jobs";
import { metrics } from "../lib/logger";
import { D, nextNumber, prisma, tx } from "../lib/prisma";
import { receiveIntoLot } from "../lib/stock";
import type { POStatus } from "../generated/prisma/enums";

export const purchasingRouter = Router();
purchasingRouter.use(authenticate);

export const PO_TRANSITIONS: Record<POStatus, POStatus[]> = {
  DRAFT: ["PENDING_APPROVAL", "CANCELLED"],
  PENDING_APPROVAL: ["APPROVED", "DRAFT", "CANCELLED"],
  APPROVED: ["SENT", "CANCELLED"],
  SENT: ["ACKNOWLEDGED", "PARTIALLY_RECEIVED", "RECEIVED", "CANCELLED"],
  ACKNOWLEDGED: ["PARTIALLY_RECEIVED", "RECEIVED", "CANCELLED"],
  PARTIALLY_RECEIVED: ["PARTIALLY_RECEIVED", "RECEIVED", "CLOSED"],
  RECEIVED: ["CLOSED"],
  CLOSED: [],
  CANCELLED: [],
};

const lineSchema = z.object({ itemId: z.string().min(1), qtyOrdered: z.number().positive().max(10_000_000), unitPrice: z.number().min(0).max(10_000_000) });
const poBody = z.object({
  supplierId: z.string().min(1),
  warehouseId: z.string().min(1),
  expectedDate: z.coerce.date(),
  notes: z.string().max(500).optional(),
  lines: z.array(lineSchema).min(1).max(100),
});

function scopeFor(req: Request) {
  const u = req.user!;
  if (u.role === "SUPPLIER") return { supplierId: u.supplierId ?? "none", status: { notIn: ["DRAFT", "PENDING_APPROVAL", "APPROVED"] as POStatus[] } };
  return warehouseScope(u);
}

async function loadPo(req: Request, id: string) {
  const po = await prisma.purchaseOrder.findUnique({
    where: { id },
    include: { supplier: true, lines: { orderBy: { lineNo: "asc" } }, receipts: { include: { lines: true }, orderBy: { receivedAt: "desc" } } },
  });
  if (!po) throw notFound("Purchase order");
  const u = req.user!;
  if (u.role === "SUPPLIER" && (po.supplierId !== u.supplierId || ["DRAFT", "PENDING_APPROVAL", "APPROVED"].includes(po.status))) throw notFound("Purchase order");
  if (u.role !== "SUPPLIER") assertWarehouseAccess(u, po.warehouseId);
  return po;
}

purchasingRouter.get(
  "/",
  requirePerm("po:read"),
  ah(async (req, res) => {
    const p = parse(pageQuery.extend({ status: z.string().optional(), supplierId: z.string().optional() }), req.query);
    const where = {
      ...scopeFor(req),
      ...(p.status ? { status: { in: p.status.split(",") as POStatus[] } } : {}),
      ...(p.supplierId && req.user!.role !== "SUPPLIER" ? { supplierId: p.supplierId } : {}),
      ...(p.q ? { OR: [{ number: { contains: p.q, mode: "insensitive" as const } }, { supplier: { name: { contains: p.q, mode: "insensitive" as const } } }] } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.purchaseOrder.findMany({ where, ...pageArgs(p, ["number", "createdAt", "expectedDate", "totalAmount", "status"]), include: { supplier: { select: { id: true, code: true, name: true } }, _count: { select: { lines: true, receipts: true } } } }),
      prisma.purchaseOrder.count({ where }),
    ]);
    ok(res, rows, 200, pageMeta(p, total));
  }),
);

purchasingRouter.get(
  "/:id",
  requirePerm("po:read"),
  ah(async (req, res) => {
    const po = await loadPo(req, req.params.id);
    const items = await prisma.item.findMany({ where: { id: { in: po.lines.map((l) => l.itemId) } }, select: { id: true, sku: true, name: true, unitCode: true } });
    ok(res, { ...po, lines: po.lines.map((l) => ({ ...l, item: items.find((i) => i.id === l.itemId) })) });
  }),
);

purchasingRouter.post(
  "/",
  requirePerm("po:write"),
  ah(async (req, res) => {
    const b = parse(poBody, req.body);
    assertWarehouseAccess(req.user!, b.warehouseId);
    const supplier = await prisma.supplier.findUnique({ where: { id: b.supplierId } });
    if (!supplier) throw notFound("Supplier");
    if (supplier.status === "BLOCKED") throw unprocessable("SUPPLIER_BLOCKED", "Cannot raise purchase orders against a blocked supplier");
    const items = await prisma.item.findMany({ where: { id: { in: b.lines.map((l) => l.itemId) } } });
    if (items.length !== new Set(b.lines.map((l) => l.itemId)).size) throw unprocessable("UNKNOWN_ITEM", "One or more items do not exist");
    if (new Set(b.lines.map((l) => l.itemId)).size !== b.lines.length) throw unprocessable("DUPLICATE_LINE", "Each item may appear only once per PO");
    if (items.some((i) => i.type === "FINISHED")) throw unprocessable("INVALID_ITEM_TYPE", "Finished goods cannot be purchased");
    const total = b.lines.reduce((s, l) => s.add(D(l.qtyOrdered).mul(l.unitPrice)), D(0));
    const po = await tx(async (t) => {
      const po = await t.purchaseOrder.create({
        data: {
          number: await nextNumber(t, "PO"), supplierId: b.supplierId, warehouseId: b.warehouseId, expectedDate: b.expectedDate, notes: b.notes,
          totalAmount: total.toDecimalPlaces(2), createdById: req.user!.id,
          lines: { create: b.lines.map((l, i) => ({ lineNo: i + 1, itemId: l.itemId, qtyOrdered: l.qtyOrdered, unitPrice: l.unitPrice })) },
        },
        include: { lines: true },
      });
      await audit(t, req, "po.create", "PurchaseOrder", po.id, undefined, { number: po.number, total: po.totalAmount });
      return po;
    });
    ok(res, po, 201);
  }),
);

async function transition(req: Request, id: string, to: POStatus, extra: Record<string, unknown> = {}, guard?: (po: Awaited<ReturnType<typeof loadPo>>) => void) {
  const po = await loadPo(req, id);
  assertTransition("Purchase order", po.status, to, PO_TRANSITIONS);
  guard?.(po);
  // Optimistic concurrency: the update only applies if nobody changed the PO since we read it.
  const r = await prisma.purchaseOrder.updateMany({ where: { id, version: po.version, status: po.status }, data: { status: to, version: { increment: 1 }, ...extra } });
  if (r.count !== 1) throw conflict("CONCURRENT_MODIFICATION", "Purchase order was modified by someone else; reload and retry");
  await audit(prisma, req, `po.${to.toLowerCase()}`, "PurchaseOrder", id, { status: po.status }, { status: to, ...extra });
  return prisma.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { lines: true, supplier: true } });
}

purchasingRouter.post("/:id/submit", requirePerm("po:write"), ah(async (req, res) => ok(res, await transition(req, req.params.id, "PENDING_APPROVAL"))));
purchasingRouter.post("/:id/reject", requirePerm("po:approve"), ah(async (req, res) => ok(res, await transition(req, req.params.id, "DRAFT", { notes: parse(z.object({ reason: z.string().min(3).max(300) }), req.body).reason }))));
purchasingRouter.post("/:id/cancel", requirePerm("po:write"), ah(async (req, res) => {
  const po = await loadPo(req, req.params.id);
  if (po.receipts.length) throw unprocessable("HAS_RECEIPTS", "A PO with goods receipts cannot be cancelled; close it instead");
  ok(res, await transition(req, req.params.id, "CANCELLED"));
}));
purchasingRouter.post("/:id/close", requirePerm("po:write"), ah(async (req, res) => ok(res, await transition(req, req.params.id, "CLOSED"))));

/** Approval with limits and segregation of duties. */
purchasingRouter.post(
  "/:id/approve",
  requirePerm("po:approve"),
  ah(async (req, res) => {
    const u = req.user!;
    const po = await transition(req, req.params.id, "APPROVED", { approvedById: u.id, approvedAt: new Date() }, (po) => {
      if (po.createdById === u.id && u.role !== "ADMIN") throw forbidden("Segregation of duties: you cannot approve a PO you created");
      if (u.role !== "ADMIN" && Number(po.totalAmount) > u.approvalLimit) {
        throw forbidden(`PO total ${po.totalAmount} exceeds your approval limit of ${u.approvalLimit}`);
      }
      if (po.supplier.status !== "ACTIVE") throw unprocessable("SUPPLIER_NOT_ACTIVE", `Supplier is ${po.supplier.status}`);
    });
    ok(res, po);
  }),
);

/** Send = transmit to supplier through the (mock) supplier API via a retry-safe background job. */
purchasingRouter.post(
  "/:id/send",
  requirePerm("po:write"),
  ah(async (req, res) => {
    const po = await transition(req, req.params.id, "SENT", { sentAt: new Date() });
    const job = await enqueue("supplier.sendPO", { poId: po.id }, `sendPO:${po.id}`);
    ok(res, { ...po, transmission: { jobId: job.id, status: job.status, mocked: true } });
  }),
);

purchasingRouter.post(
  "/:id/acknowledge",
  requirePerm("po:acknowledge"),
  ah(async (req, res) => {
    const b = parse(z.object({ promisedDate: z.coerce.date() }), req.body);
    ok(res, await transition(req, req.params.id, "ACKNOWLEDGED", { promisedDate: b.promisedDate }));
  }),
);

// ------------------------------------------------------------------ goods receipt
const receiptBody = z.object({
  deliveryNote: z.string().trim().min(3).max(60),
  lines: z
    .array(
      z.object({
        poLineId: z.string().min(1),
        qtyReceived: z.number().min(0).max(10_000_000),
        qtyRejected: z.number().min(0).max(10_000_000).default(0),
        lotNumber: z.string().trim().max(60).optional(),
        binCode: z.string().max(20).optional(),
      }),
    )
    .min(1),
});

export async function postGoodsReceipt(req: Pick<Request, "user" | "id">, poId: string, input: z.infer<typeof receiptBody>, idempotencyKey?: string) {
  const user = req.user!;
  return tx(async (t) => {
    // Serialize receipts per PO.
    const [locked] = await t.$queryRaw<{ id: string }[]>`SELECT id FROM "PurchaseOrder" WHERE id = ${poId} FOR UPDATE`;
    if (!locked) throw notFound("Purchase order");
    const po = await t.purchaseOrder.findUniqueOrThrow({ where: { id: poId }, include: { lines: true } });
    assertWarehouseAccess(user, po.warehouseId);
    if (!["SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"].includes(po.status)) throw conflict("INVALID_STATE_TRANSITION", `Cannot receive against a PO in status ${po.status}`);
    const dup = await t.goodsReceipt.findUnique({ where: { poId_deliveryNote: { poId, deliveryNote: input.deliveryNote } } });
    if (dup) {
      metrics.inc("duplicate_receipt_blocked");
      throw conflict("DUPLICATE_RECEIPT", `Delivery note ${input.deliveryNote} was already received as ${dup.number}`, { receiptId: dup.id });
    }
    const number = await nextNumber(t, "GRN");
    const receipt = await t.goodsReceipt.create({ data: { number, poId, warehouseId: po.warehouseId, deliveryNote: input.deliveryNote, idempotencyKey, receivedById: user.id } });
    if (new Set(input.lines.map((l) => l.poLineId)).size !== input.lines.length) throw unprocessable("DUPLICATE_LINE", "Each PO line may appear once per receipt");
    for (const [i, l] of input.lines.entries()) {
      const pl = po.lines.find((x) => x.id === l.poLineId);
      if (!pl) throw unprocessable("UNKNOWN_PO_LINE", `Line ${l.poLineId} does not belong to this PO`);
      if (l.qtyReceived + l.qtyRejected <= 0) throw unprocessable("INVALID_QUANTITY", `Line ${pl.lineNo}: nothing received`);
      // Over-receipt guard, done as a conditional update so concurrent receipts can't overshoot.
      const n = await t.$executeRaw`UPDATE "PurchaseOrderLine" SET "qtyReceived" = "qtyReceived" + ${String(l.qtyReceived)}::numeric
        WHERE id = ${pl.id} AND "qtyReceived" + ${String(l.qtyReceived)}::numeric <= "qtyOrdered"`;
      if (n !== 1) throw unprocessable("OVER_RECEIPT", `Line ${pl.lineNo}: receiving ${l.qtyReceived} would exceed ordered qty ${pl.qtyOrdered} (already ${pl.qtyReceived})`);
      const lotNumber = l.lotNumber || `${number}-L${i + 1}`;
      await t.goodsReceiptLine.create({ data: { receiptId: receipt.id, poLineId: pl.id, itemId: pl.itemId, qtyReceived: l.qtyReceived, qtyRejected: l.qtyRejected, lotNumber, binCode: l.binCode } });
      if (l.qtyReceived > 0) {
        await receiveIntoLot(t, {
          itemId: pl.itemId, warehouseId: po.warehouseId, qty: l.qtyReceived, lotNumber, sourceType: "GOODS_RECEIPT", sourceId: receipt.id, supplierId: po.supplierId,
          ledgerType: "RECEIPT", refType: "GoodsReceipt", refId: receipt.id, userId: user.id,
        });
      }
    }
    const lines = await t.purchaseOrderLine.findMany({ where: { poId } });
    const complete = lines.every((l) => D(l.qtyReceived).gte(l.qtyOrdered));
    const to: POStatus = complete ? "RECEIVED" : "PARTIALLY_RECEIVED";
    await t.purchaseOrder.update({ where: { id: poId }, data: { status: to, version: { increment: 1 } } });
    await audit(t, req, "receipt.post", "GoodsReceipt", receipt.id, undefined, { po: po.number, deliveryNote: input.deliveryNote, poStatus: to });
    metrics.inc("goods_receipt_posted");
    return t.goodsReceipt.findUniqueOrThrow({ where: { id: receipt.id }, include: { lines: true } });
  });
}

purchasingRouter.post(
  "/:id/receipts",
  requirePerm("receipt:write"),
  idempotent(false),
  ah(async (req, res) => {
    const b = parse(receiptBody, req.body);
    ok(res, await postGoodsReceipt(req, req.params.id, b, req.header("Idempotency-Key") ?? undefined), 201);
  }),
);

export const receiptsRouter = Router();
receiptsRouter.use(authenticate, requirePerm("po:read"));
receiptsRouter.get(
  "/",
  ah(async (req, res) => {
    const p = parse(pageQuery, req.query);
    if (req.user!.role === "SUPPLIER") throw forbidden();
    const where = { ...warehouseScope(req.user!), ...(p.q ? { OR: [{ number: { contains: p.q, mode: "insensitive" as const } }, { deliveryNote: { contains: p.q, mode: "insensitive" as const } }] } : {}) };
    const [rows, total] = await Promise.all([
      prisma.goodsReceipt.findMany({ where, skip: (p.page - 1) * p.pageSize, take: p.pageSize, orderBy: { receivedAt: p.order }, include: { po: { include: { supplier: { select: { name: true, code: true } } } }, lines: true } }),
      prisma.goodsReceipt.count({ where }),
    ]);
    ok(res, rows, 200, pageMeta(p, total));
  }),
);

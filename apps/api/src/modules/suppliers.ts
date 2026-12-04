import { Router } from "express";
import { z } from "zod";
import { audit } from "../lib/audit";
import { authenticate, requirePerm } from "../lib/auth";
import { conflict, forbidden, notFound } from "../lib/errors";
import { ah, ok, pageArgs, pageMeta, pageQuery, parse } from "../lib/http";
import { prisma } from "../lib/prisma";
import { supplierApi } from "../lib/adapters";

export const suppliersRouter = Router();
suppliersRouter.use(authenticate, requirePerm("supplier:read"));

const supplierBody = z.object({
  code: z.string().regex(/^SUP-[A-Z0-9]{2,10}$/, "Code must look like SUP-XXX"),
  name: z.string().min(2).max(120),
  email: z.string().email(),
  phone: z.string().max(30).optional(),
  country: z.string().length(2).default("IN"),
  leadTimeDays: z.number().int().min(0).max(365).default(7),
  paymentTerms: z.enum(["NET15", "NET30", "NET45", "NET60", "PREPAID"]).default("NET30"),
  apiEndpoint: z.string().max(200).optional(),
});

/** On-time %, fill rate and reject rate computed from receipts (system of record). */
export async function supplierPerformance(supplierIds?: string[]) {
  const pos = await prisma.purchaseOrder.findMany({
    where: { ...(supplierIds ? { supplierId: { in: supplierIds } } : {}), status: { notIn: ["DRAFT", "CANCELLED", "PENDING_APPROVAL"] } },
    include: { lines: true, receipts: { include: { lines: true } } },
  });
  const by = new Map<string, { orders: number; onTime: number; received: number; ordered: number; rejected: number; delayDays: number; late: number; spend: number }>();
  for (const po of pos) {
    const s = by.get(po.supplierId) ?? { orders: 0, onTime: 0, received: 0, ordered: 0, rejected: 0, delayDays: 0, late: 0, spend: 0 };
    s.orders++;
    s.spend += Number(po.totalAmount);
    s.ordered += po.lines.reduce((a, l) => a + Number(l.qtyOrdered), 0);
    for (const r of po.receipts) {
      s.received += r.lines.reduce((a, l) => a + Number(l.qtyReceived), 0);
      s.rejected += r.lines.reduce((a, l) => a + Number(l.qtyRejected), 0);
    }
    const first = po.receipts.sort((a, b) => +a.receivedAt - +b.receivedAt)[0];
    if (first) {
      const delay = (+first.receivedAt - +po.expectedDate) / 86400000;
      if (delay <= 0.5) s.onTime++;
      else { s.late++; s.delayDays += delay; }
    } else if (po.expectedDate < new Date()) {
      s.late++;
      s.delayDays += (Date.now() - +po.expectedDate) / 86400000;
    }
    by.set(po.supplierId, s);
  }
  return by;
}

suppliersRouter.get(
  "/",
  ah(async (req, res) => {
    const p = parse(pageQuery.extend({ status: z.enum(["ACTIVE", "ON_HOLD", "BLOCKED"]).optional() }), req.query);
    const where = {
      ...(req.user!.role === "SUPPLIER" ? { id: req.user!.supplierId ?? "none" } : {}),
      ...(p.status ? { status: p.status } : {}),
      ...(p.q ? { OR: [{ name: { contains: p.q, mode: "insensitive" as const } }, { code: { contains: p.q, mode: "insensitive" as const } }] } : {}),
    };
    const [rows, total] = await Promise.all([prisma.supplier.findMany({ where, ...pageArgs(p, ["name", "code", "createdAt", "leadTimeDays"], "name"), include: { _count: { select: { purchaseOrders: true } } } }), prisma.supplier.count({ where })]);
    const perf = await supplierPerformance(rows.map((r) => r.id));
    ok(
      res,
      rows.map((r) => {
        const s = perf.get(r.id);
        const done = s ? s.onTime + s.late : 0;
        return {
          ...r,
          performance: s
            ? { orders: s.orders, onTimePct: done ? Math.round((s.onTime / done) * 1000) / 10 : null, rejectPct: s.received ? Math.round((s.rejected / s.received) * 1000) / 10 : 0, avgDelayDays: s.late ? Math.round((s.delayDays / s.late) * 10) / 10 : 0, spend: s.spend }
            : null,
        };
      }),
      200,
      pageMeta(p, total),
    );
  }),
);

suppliersRouter.get(
  "/:id",
  ah(async (req, res) => {
    if (req.user!.role === "SUPPLIER" && req.user!.supplierId !== req.params.id) throw forbidden("Suppliers can only view their own profile");
    const s = await prisma.supplier.findUnique({ where: { id: req.params.id }, include: { purchaseOrders: { orderBy: { createdAt: "desc" }, take: 20 } } });
    if (!s) throw notFound("Supplier");
    const perf = (await supplierPerformance([s.id])).get(s.id) ?? null;
    ok(res, { ...s, performance: perf });
  }),
);

suppliersRouter.post(
  "/",
  requirePerm("supplier:write"),
  ah(async (req, res) => {
    const b = parse(supplierBody, req.body);
    if (await prisma.supplier.findUnique({ where: { code: b.code } })) throw conflict("DUPLICATE", `Supplier ${b.code} already exists`);
    const s = await prisma.supplier.create({ data: b });
    await audit(prisma, req, "supplier.create", "Supplier", s.id, undefined, s);
    ok(res, s, 201);
  }),
);

suppliersRouter.patch(
  "/:id",
  requirePerm("supplier:write"),
  ah(async (req, res) => {
    const b = parse(supplierBody.partial().omit({ code: true }).extend({ status: z.enum(["ACTIVE", "ON_HOLD", "BLOCKED"]).optional() }), req.body);
    const before = await prisma.supplier.findUnique({ where: { id: req.params.id } });
    if (!before) throw notFound("Supplier");
    const s = await prisma.supplier.update({ where: { id: before.id }, data: b });
    await audit(prisma, req, "supplier.update", "Supplier", s.id, before, s);
    ok(res, s);
  }),
);

/** Supplier API sandbox: live price/lead-time quote (MOCK). */
suppliersRouter.get(
  "/:id/quote/:sku",
  ah(async (req, res) => {
    const s = await prisma.supplier.findUnique({ where: { id: req.params.id } });
    if (!s) throw notFound("Supplier");
    ok(res, await supplierApi.quote(s.code, req.params.sku));
  }),
);

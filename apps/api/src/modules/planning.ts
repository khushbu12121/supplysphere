/**
 * Planning & analytics façade. Express owns the data: it assembles a dataset from
 * PostgreSQL and posts it to the stateless FastAPI service, which only computes.
 */
import { Router } from "express";
import { z } from "zod";
import { authenticate, requirePerm, warehouseScope } from "../lib/auth";
import { notFound } from "../lib/errors";
import { ah, ok, parse } from "../lib/http";
import { callPlanning } from "../lib/planningClient";
import { D, prisma } from "../lib/prisma";
import { cached } from "../lib/cache";
import { convert } from "../lib/units";
import { explode } from "./bom";

export const planningRouter = Router();
planningRouter.use(authenticate);

const today = () => new Date().toISOString().slice(0, 10);
const iso = (d: Date) => d.toISOString().slice(0, 10);

async function availableByItem(warehouseIds: string[] | null) {
  const bals = await prisma.stockBalance.findMany({ where: warehouseIds ? { warehouseId: { in: warehouseIds } } : {} });
  const m = new Map<string, number>();
  for (const b of bals) m.set(b.itemId, (m.get(b.itemId) ?? 0) + Number(b.onHand) - Number(b.reserved));
  return m;
}

/** Build the MRP dataset: items, active BOMs (unit-converted), demand, scheduled receipts. */
export async function buildMrpDataset(opts: { horizonDays: number; demands?: { itemId: string; qty: number; dueDate: string }[]; warehouseIds: string[] | null }) {
  const [items, boms, openPos, openWos] = await Promise.all([
    prisma.item.findMany({ where: { active: true } }),
    prisma.bom.findMany({ where: { status: "ACTIVE" }, include: { lines: { include: { component: true } } } }),
    prisma.purchaseOrder.findMany({ where: { status: { in: ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"] } }, include: { lines: true } }),
    prisma.workOrder.findMany({ where: { status: { in: ["PLANNED", "MATERIALS_RESERVED", "RELEASED", "IN_PROGRESS"] } } }),
  ]);
  const avail = await availableByItem(opts.warehouseIds);
  const bomPayload = [];
  for (const b of boms) {
    const components = [];
    for (const l of b.lines) components.push({ component_id: l.componentItemId, qty_per_output: Number(await convert(l.qty, l.unitCode, l.component.unitCode)), scrap_pct: Number(l.scrapPct) });
    bomPayload.push({ product_id: b.productItemId, output_qty: Number(b.outputQty), components });
  }
  const scheduled = [
    ...openPos.flatMap((po) => po.lines.filter((l) => D(l.qtyOrdered).gt(l.qtyReceived)).map((l) => ({ item_id: l.itemId, qty: Number(D(l.qtyOrdered).sub(l.qtyReceived)), due_date: iso(po.promisedDate ?? po.expectedDate), reference: po.number }))),
    ...openWos.filter((w) => D(w.qtyPlanned).gt(w.qtyProduced)).map((w) => ({ item_id: w.productItemId, qty: Number(D(w.qtyPlanned).sub(w.qtyProduced)), due_date: iso(w.dueDate), reference: w.number })),
  ];
  // Unreserved open work orders also create dependent demand on their components.
  const woDemand = [];
  for (const w of openWos.filter((w) => w.status === "PLANNED")) {
    const { lines } = await explode(w.bomId, w.qtyPlanned);
    for (const l of lines) woDemand.push({ item_id: l.itemId, qty: Number(l.required), due_date: iso(w.dueDate), reference: w.number });
  }
  // Default independent demand: open dispatch backlog for finished goods.
  const demands =
    opts.demands?.map((d) => ({ item_id: d.itemId, qty: d.qty, due_date: d.dueDate, reference: "MPS" })) ??
    (await prisma.dispatchLine.findMany({ where: { dispatch: { status: { in: ["DRAFT"] } } }, include: { dispatch: true } })).map((l) => ({ item_id: l.itemId, qty: Number(l.qty), due_date: iso(l.dispatch.requestedDate), reference: l.dispatch.number }));
  return {
    as_of: today(),
    horizon_days: opts.horizonDays,
    items: items.map((i) => ({ id: i.id, sku: i.sku, type: i.type, unit: i.unitCode, lead_time_days: i.leadTimeDays, safety_stock: Number(i.safetyStock), available: Math.round((avail.get(i.id) ?? 0) * 10000) / 10000 })),
    boms: bomPayload,
    demands: [...demands, ...woDemand].filter((d) => d.qty > 0),
    scheduled_receipts: scheduled.filter((s) => s.qty > 0),
  };
}

planningRouter.post(
  "/mrp",
  requirePerm("planning:run"),
  ah(async (req, res) => {
    const b = parse(z.object({ horizonDays: z.number().int().min(1).max(365).default(60), demands: z.array(z.object({ itemId: z.string(), qty: z.number().positive(), dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })).max(500).optional() }), req.body ?? {});
    const dataset = await buildMrpDataset({ ...b, warehouseIds: req.user!.warehouseIds });
    ok(res, await callPlanning("/v1/mrp", dataset, req.id));
  }),
);

planningRouter.get(
  "/shortages",
  requirePerm("planning:run"),
  ah(async (req, res) => {
    const wos = await prisma.workOrder.findMany({ where: { ...warehouseScope(req.user!), status: { in: ["PLANNED", "MATERIALS_RESERVED", "RELEASED", "IN_PROGRESS"] } }, include: { reservations: true } });
    const requirements = [];
    for (const w of wos) {
      const remaining = D(w.qtyPlanned).sub(w.qtyProduced).sub(w.qtyScrapped);
      if (remaining.lte(0)) continue;
      const { lines } = await explode(w.bomId, remaining);
      for (const l of lines) {
        const r = w.reservations.find((x) => x.itemId === l.itemId && x.status === "ACTIVE");
        requirements.push({ work_order: w.number, item_id: l.itemId, sku: l.sku, required: Number(l.required), reserved: r ? Number(D(r.qtyReserved).sub(r.qtyConsumed)) : 0, need_date: iso(w.dueDate) });
      }
    }
    const avail = await availableByItem(req.user!.warehouseIds);
    const items = await prisma.item.findMany({ where: { id: { in: [...new Set(requirements.map((r) => r.item_id))] } } });
    const onOrder = await prisma.purchaseOrderLine.findMany({ where: { itemId: { in: items.map((i) => i.id) }, po: { status: { in: ["APPROVED", "SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"] } } } });
    const stock = items.map((i) => ({ item_id: i.id, sku: i.sku, available: avail.get(i.id) ?? 0, lead_time_days: i.leadTimeDays, on_order: onOrder.filter((l) => l.itemId === i.id).reduce((s, l) => s + Number(l.qtyOrdered) - Number(l.qtyReceived), 0) }));
    ok(res, await callPlanning("/v1/shortages", { as_of: today(), requirements, stock }, req.id));
  }),
);

planningRouter.get(
  "/reorder-points",
  requirePerm("planning:run"),
  ah(async (req, res) => {
    const days = 28;
    const since = new Date(Date.now() - days * 86400000);
    const items = await prisma.item.findMany({ where: { type: { in: ["RAW", "SEMI_FINISHED"] }, active: true } });
    const issues = await prisma.stockLedger.findMany({ where: { type: "ISSUE", createdAt: { gte: since } } });
    const hist = await prisma.demandHistory.findMany({ where: { itemId: { in: items.map((i) => i.id) } }, orderBy: { period: "desc" } });
    const avail = await availableByItem(req.user!.warehouseIds);
    const payload = items.map((i) => {
      const daily = Array.from({ length: days }, () => 0);
      for (const e of issues.filter((x) => x.itemId === i.id)) {
        const idx = days - 1 - Math.floor((Date.now() - +e.createdAt) / 86400000);
        if (idx >= 0) daily[idx] += -Number(e.qty);
      }
      // Fall back to monthly demand history (÷30) when there is little live consumption yet.
      const h = hist.filter((x) => x.itemId === i.id).slice(0, 3);
      const usage = daily.some((d) => d > 0) ? daily : h.length ? h.flatMap((m) => Array.from({ length: 10 }, (_, k) => (Number(m.qty) / 30) * (0.85 + (k % 3) * 0.15))) : daily;
      return { item_id: i.id, sku: i.sku, lead_time_days: i.leadTimeDays, daily_usage: usage.length >= 7 ? usage : [...usage, ...Array(7).fill(0)], unit_cost: Number(i.standardCost), available: avail.get(i.id) ?? 0 };
    });
    const sl = Number(req.query.serviceLevel ?? 0.95);
    ok(res, await callPlanning("/v1/reorder-points", { service_level: sl >= 0.5 && sl <= 0.999 ? sl : 0.95, items: payload }, req.id));
  }),
);

planningRouter.get(
  "/forecast/:itemId",
  requirePerm("planning:run"),
  ah(async (req, res) => {
    const item = await prisma.item.findUnique({ where: { id: req.params.itemId } });
    if (!item) throw notFound("Item");
    const hist = await prisma.demandHistory.findMany({ where: { itemId: item.id }, orderBy: { period: "asc" } });
    const q = parse(z.object({ periods: z.coerce.number().int().min(1).max(12).default(3), method: z.enum(["auto", "moving_average", "exp_smoothing", "linear_trend"]).default("auto") }), req.query);
    const r = await callPlanning<Record<string, unknown>>("/v1/forecast", { item_id: item.id, history: hist.map((h) => ({ period: iso(h.period), qty: Number(h.qty) })), periods: q.periods, method: q.method }, req.id);
    ok(res, { ...r, sku: item.sku, history: hist.map((h) => ({ period: iso(h.period), qty: Number(h.qty) })) });
  }),
);

planningRouter.get(
  "/capacity",
  requirePerm("planning:run"),
  ah(async (req, res) => {
    const horizon = Math.min(120, Math.max(1, Number(req.query.horizonDays ?? 14)));
    const [wcs, wos, downtime] = await Promise.all([
      prisma.workCenter.findMany(),
      prisma.workOrder.findMany({ where: { ...warehouseScope(req.user!), workCenterId: { not: null }, status: { in: ["PLANNED", "MATERIALS_RESERVED", "RELEASED", "IN_PROGRESS"] } } }),
      prisma.downtimeEvent.findMany({ where: { OR: [{ endedAt: null }, { endedAt: { gte: new Date() } }] } }),
    ]);
    const end = Date.now() + horizon * 86400000;
    const dt: Record<string, number> = {};
    for (const e of downtime) {
      const s = Math.max(+e.startedAt, Date.now()), f = Math.min(+(e.endedAt ?? new Date(end)), end);
      if (f > s) dt[e.workCenterId] = (dt[e.workCenterId] ?? 0) + (f - s) / 3600000;
    }
    ok(res, await callPlanning("/v1/capacity", {
      as_of: today(), horizon_days: horizon,
      work_centers: wcs.map((w) => ({ id: w.id, code: w.code, rate_per_hour: Number(w.ratePerHour), hours_per_day: Number(w.hoursPerDay), efficiency: Number(w.efficiency) })),
      orders: wos.map((w) => ({ id: w.id, number: w.number, work_center_id: w.workCenterId!, remaining_qty: Math.max(0, Number(w.qtyPlanned) - Number(w.qtyProduced)), due_date: iso(w.dueDate), priority: w.priority })),
      downtime_hours: dt,
    }, req.id));
  }),
);

// ------------------------------------------------------------------ analytics
export const analyticsRouter = Router();
analyticsRouter.use(authenticate, requirePerm("analytics:read"));

const since = (days: number) => new Date(Date.now() - days * 86400000);

analyticsRouter.get(
  "/supplier-performance",
  ah(async (req, res) => {
    const data = await cached("analytics:supplier", 60, async () => {
      const pos = await prisma.purchaseOrder.findMany({ where: { status: { notIn: ["DRAFT", "PENDING_APPROVAL", "CANCELLED"] } }, include: { supplier: true, lines: true, receipts: { include: { lines: true } } } });
      return callPlanning("/v1/analytics/supplier-performance", {
        as_of: new Date().toISOString(),
        orders: pos.map((p) => ({
          supplier_id: p.supplierId, supplier_name: p.supplier.name, po_number: p.number, order_date: p.orderDate.toISOString(), expected_date: p.expectedDate.toISOString(),
          ordered_qty: p.lines.reduce((s, l) => s + Number(l.qtyOrdered), 0), value: Number(p.totalAmount),
          receipts: p.receipts.map((r) => ({ received_at: r.receivedAt.toISOString(), received: r.lines.reduce((s, l) => s + Number(l.qtyReceived), 0), rejected: r.lines.reduce((s, l) => s + Number(l.qtyRejected), 0) })),
        })),
      }, req.id);
    });
    ok(res, data);
  }),
);

analyticsRouter.get(
  "/inventory-aging",
  ah(async (req, res) => {
    const lots = await prisma.stockLot.findMany({ where: { qtyRemaining: { gt: 0 }, ...warehouseScope(req.user!) } });
    const items = await prisma.item.findMany({ where: { id: { in: [...new Set(lots.map((l) => l.itemId))] } } });
    ok(res, await callPlanning("/v1/analytics/inventory-aging", {
      as_of: new Date().toISOString(),
      lots: lots.map((l) => { const i = items.find((x) => x.id === l.itemId)!; return { item_id: l.itemId, sku: i.sku, qty: Number(l.qtyRemaining), unit_cost: Number(i.standardCost), received_at: l.receivedAt.toISOString(), status: l.status }; }),
    }, req.id));
  }),
);

analyticsRouter.get(
  "/production-yield",
  ah(async (req, res) => {
    const batches = await prisma.productionBatch.findMany({ where: { producedAt: { gte: since(Number(req.query.days ?? 90)) }, ...warehouseScope(req.user!) }, include: { workOrder: true, inspections: { orderBy: { createdAt: "asc" }, take: 1 } } });
    const items = await prisma.item.findMany({ where: { id: { in: [...new Set(batches.map((b) => b.itemId))] } } });
    ok(res, await callPlanning("/v1/analytics/production-yield", {
      batches: batches.map((b) => ({ batch_number: b.batchNumber, work_order: b.workOrder.number, sku: items.find((i) => i.id === b.itemId)!.sku, good: b.status === "REJECTED" ? 0 : Number(b.qtyProduced), scrap: Number(b.qtyScrapped) + (b.status === "REJECTED" ? Number(b.qtyProduced) : 0), first_result: b.inspections[0]?.result ?? null, final_status: b.status })),
    }, req.id));
  }),
);

analyticsRouter.get(
  "/order-fulfilment",
  ah(async (req, res) => {
    const orders = await prisma.dispatchOrder.findMany({ where: { createdAt: { gte: since(Number(req.query.days ?? 90)) }, ...warehouseScope(req.user!) }, include: { lines: true } });
    ok(res, await callPlanning("/v1/analytics/order-fulfilment", {
      as_of: new Date().toISOString(),
      orders: orders.map((o) => ({ number: o.number, created_at: o.createdAt.toISOString(), requested_date: o.requestedDate.toISOString(), shipped_at: o.shippedAt?.toISOString() ?? null, delivered_at: o.deliveredAt?.toISOString() ?? null, qty: o.lines.reduce((s, l) => s + Number(l.qty), 0), status: o.status })),
    }, req.id));
  }),
);

analyticsRouter.get(
  "/downtime",
  ah(async (req, res) => {
    const days = Number(req.query.days ?? 30);
    const start = since(days), end = new Date();
    const [events, wcs] = await Promise.all([prisma.downtimeEvent.findMany({ where: { startedAt: { lte: end }, OR: [{ endedAt: null }, { endedAt: { gte: start } }] }, include: { workCenter: true } }), prisma.workCenter.findMany()]);
    ok(res, await callPlanning("/v1/analytics/downtime", {
      period_start: start.toISOString(), period_end: end.toISOString(),
      scheduled_hours_per_day: Object.fromEntries(wcs.map((w) => [w.code, Number(w.hoursPerDay)])),
      events: events.map((e) => ({ work_center: e.workCenter.code, category: e.category, reason: e.reason, started_at: e.startedAt.toISOString(), ended_at: e.endedAt?.toISOString() ?? null })),
    }, req.id));
  }),
);

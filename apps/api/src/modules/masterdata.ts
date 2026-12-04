import { Router } from "express";
import { z } from "zod";
import { audit } from "../lib/audit";
import { authenticate, requirePerm, warehouseScope } from "../lib/auth";
import { conflict, notFound } from "../lib/errors";
import { ah, ok, pageArgs, pageMeta, pageQuery, parse } from "../lib/http";
import { prisma } from "../lib/prisma";

export const masterRouter = Router();
masterRouter.use(authenticate);

masterRouter.get(
  "/plants",
  ah(async (_req, res) => ok(res, await prisma.plant.findMany({ include: { warehouses: true, workCenters: true }, orderBy: { code: "asc" } }))),
);

masterRouter.get(
  "/warehouses",
  ah(async (req, res) => {
    const rows = await prisma.warehouse.findMany({
      where: req.user!.warehouseIds === null ? {} : { id: { in: req.user!.warehouseIds } },
      include: { plant: true, bins: true, _count: { select: { balances: true } } },
      orderBy: { code: "asc" },
    });
    ok(res, rows);
  }),
);

masterRouter.get("/units", ah(async (_req, res) => ok(res, { units: await prisma.unit.findMany(), conversions: await prisma.unitConversion.findMany() })));
masterRouter.get("/work-centers", ah(async (_req, res) => ok(res, await prisma.workCenter.findMany({ include: { plant: true } }))));

const itemQuery = pageQuery.extend({ type: z.enum(["RAW", "SEMI_FINISHED", "FINISHED"]).optional() });

masterRouter.get(
  "/items",
  ah(async (req, res) => {
    const p = parse(itemQuery, req.query);
    const where = {
      ...(p.type ? { type: p.type } : {}),
      ...(p.q ? { OR: [{ sku: { contains: p.q, mode: "insensitive" as const } }, { name: { contains: p.q, mode: "insensitive" as const } }] } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.item.findMany({ where, ...pageArgs(p, ["sku", "name", "type", "createdAt"], "sku"), include: { balances: { where: warehouseScope(req.user!) } } }),
      prisma.item.count({ where }),
    ]);
    ok(res, rows.map((i) => ({ ...i, onHand: i.balances.reduce((s, b) => s + Number(b.onHand), 0), reserved: i.balances.reduce((s, b) => s + Number(b.reserved), 0), balances: undefined })), 200, pageMeta(p, total));
  }),
);

/** Barcode / QR lookup used by the scanner UI: resolves item SKU/barcode, lot numbers and batch numbers. */
masterRouter.get(
  "/scan/:code",
  ah(async (req, res) => {
    const code = req.params.code.trim();
    const item = await prisma.item.findFirst({ where: { OR: [{ barcode: code }, { sku: code }] }, include: { balances: { where: warehouseScope(req.user!), include: { warehouse: true } } } });
    if (item) return ok(res, { kind: "ITEM", item });
    const batch = await prisma.productionBatch.findUnique({ where: { batchNumber: code }, include: { workOrder: true, inspections: true } });
    if (batch) return ok(res, { kind: "BATCH", batch });
    const lot = await prisma.stockLot.findFirst({ where: { lotNumber: code, ...warehouseScope(req.user!) } });
    if (lot) {
      const item = await prisma.item.findUnique({ where: { id: lot.itemId } });
      return ok(res, { kind: "LOT", lot, item });
    }
    const po = await prisma.purchaseOrder.findUnique({ where: { number: code }, include: { supplier: true, lines: true } });
    if (po && req.user!.role !== "SUPPLIER") return ok(res, { kind: "PURCHASE_ORDER", po });
    throw notFound(`Code ${code}`);
  }),
);

const itemBody = z.object({
  sku: z.string().regex(/^[A-Z0-9][A-Z0-9\-_.]{1,39}$/, "SKU must be uppercase alphanumeric"),
  name: z.string().min(2).max(120),
  type: z.enum(["RAW", "SEMI_FINISHED", "FINISHED"]),
  unitCode: z.string().min(1).max(10),
  barcode: z.string().max(64).optional(),
  standardCost: z.number().min(0).default(0),
  reorderPoint: z.number().min(0).default(0),
  safetyStock: z.number().min(0).default(0),
  leadTimeDays: z.number().int().min(0).max(365).default(7),
});

masterRouter.post(
  "/items",
  requirePerm("item:write"),
  ah(async (req, res) => {
    const b = parse(itemBody, req.body);
    if (!(await prisma.unit.findUnique({ where: { code: b.unitCode } }))) throw conflict("UNKNOWN_UNIT", `Unit ${b.unitCode} does not exist`);
    if (await prisma.item.findUnique({ where: { sku: b.sku } })) throw conflict("DUPLICATE", `SKU ${b.sku} already exists`);
    const item = await prisma.item.create({ data: b });
    await audit(prisma, req, "item.create", "Item", item.id, undefined, item);
    ok(res, item, 201);
  }),
);

masterRouter.patch(
  "/items/:id",
  requirePerm("item:write"),
  ah(async (req, res) => {
    const b = parse(itemBody.partial().omit({ sku: true, type: true, unitCode: true }), req.body);
    const before = await prisma.item.findUnique({ where: { id: req.params.id } });
    if (!before) throw notFound("Item");
    const item = await prisma.item.update({ where: { id: before.id }, data: b });
    await audit(prisma, req, "item.update", "Item", item.id, before, item);
    ok(res, item);
  }),
);

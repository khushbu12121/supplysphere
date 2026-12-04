import { Router } from "express";
import { z } from "zod";
import { audit } from "../lib/audit";
import { authenticate, requirePerm } from "../lib/auth";
import { assertTransition, notFound, unprocessable } from "../lib/errors";
import { ah, ok, parse } from "../lib/http";
import { D, DecValue, Prisma, prisma, Tx } from "../lib/prisma";
import { convert } from "../lib/units";
import type { BomStatus } from "../generated/prisma/enums";

export const bomRouter = Router();
bomRouter.use(authenticate, requirePerm("inventory:read"));

const BOM_TRANSITIONS: Record<BomStatus, BomStatus[]> = { DRAFT: ["ACTIVE", "OBSOLETE"], ACTIVE: ["OBSOLETE"], OBSOLETE: [] };

export interface BomIssue {
  code: string;
  message: string;
  componentSku?: string;
}

/** BOM validation: positive qty, known & convertible units, no self-reference, no cycles, no finished goods as raw input. */
export async function validateBom(db: Tx | typeof prisma, productItemId: string, lines: { componentItemId: string; qty: number | Prisma.Decimal; unitCode: string; scrapPct?: number | Prisma.Decimal }[]) {
  const issues: BomIssue[] = [];
  if (!lines.length) issues.push({ code: "EMPTY_BOM", message: "BOM must have at least one component" });
  const items = await db.item.findMany({ where: { id: { in: [productItemId, ...lines.map((l) => l.componentItemId)] } } });
  const product = items.find((i) => i.id === productItemId);
  if (!product) issues.push({ code: "UNKNOWN_PRODUCT", message: "Product item does not exist" });
  else if (product.type === "RAW") issues.push({ code: "INVALID_PRODUCT", message: "Raw materials cannot have a BOM" });
  const seen = new Set<string>();
  for (const l of lines) {
    const c = items.find((i) => i.id === l.componentItemId);
    if (!c) { issues.push({ code: "UNKNOWN_COMPONENT", message: `Component ${l.componentItemId} does not exist` }); continue; }
    if (seen.has(c.id)) issues.push({ code: "DUPLICATE_COMPONENT", message: `${c.sku} listed twice`, componentSku: c.sku });
    seen.add(c.id);
    if (c.id === productItemId) issues.push({ code: "SELF_REFERENCE", message: "A product cannot consume itself", componentSku: c.sku });
    if (c.type === "FINISHED") issues.push({ code: "FINISHED_AS_COMPONENT", message: `${c.sku} is a finished good`, componentSku: c.sku });
    if (D(l.qty).lte(0)) issues.push({ code: "NON_POSITIVE_QTY", message: `${c.sku}: quantity must be > 0`, componentSku: c.sku });
    if (D(l.scrapPct ?? 0).lt(0) || D(l.scrapPct ?? 0).gte(100)) issues.push({ code: "INVALID_SCRAP", message: `${c.sku}: scrap % must be 0–99.99`, componentSku: c.sku });
    try {
      await convert(1, l.unitCode, c.unitCode);
    } catch {
      issues.push({ code: "UNIT_MISMATCH", message: `${c.sku}: cannot convert ${l.unitCode} to stock unit ${c.unitCode}`, componentSku: c.sku });
    }
  }
  // Cycle detection across active/draft BOMs of semi-finished components (multi-level).
  const visit = async (itemId: string, path: string[]): Promise<void> => {
    const bom = await db.bom.findFirst({ where: { productItemId: itemId, status: "ACTIVE" }, include: { lines: true } });
    if (!bom) return;
    for (const l of bom.lines) {
      if (l.componentItemId === productItemId) { issues.push({ code: "CIRCULAR_BOM", message: `Circular reference via ${[...path, l.componentItemId].length} levels` }); return; }
      if (path.length < 10) await visit(l.componentItemId, [...path, l.componentItemId]);
    }
  };
  for (const l of lines) if (items.find((i) => i.id === l.componentItemId)?.type === "SEMI_FINISHED") await visit(l.componentItemId, [l.componentItemId]);
  // Plausibility: rolled-up material cost far above the product's standard cost usually means a
  // unit/quantity error (e.g. 3200 KG typed instead of 3200 G). Flags the classic "incorrect BOM".
  if (product && D(product.standardCost).gt(0) && !issues.some((i) => i.code === "UNIT_MISMATCH")) {
    let rolled = D(0);
    for (const l of lines) {
      const c = items.find((i) => i.id === l.componentItemId);
      if (c) rolled = rolled.add((await convert(l.qty, l.unitCode, c.unitCode)).mul(c.standardCost));
    }
    if (rolled.gt(D(product.standardCost).mul(3))) {
      issues.push({ code: "COST_ROLLUP_ANOMALY", message: `Material cost ${rolled.toFixed(2)} is over 3× the product standard cost ${D(product.standardCost).toFixed(2)} — check quantities/units` });
    }
  }
  return issues;
}

/**
 * Requirement explosion for a quantity of product (single level — semi-finished items are
 * produced on their own work orders). qty_per_output / outputQty × planned × (1 + scrap%),
 * converted into the component's stock unit.
 */
export async function explode(bomId: string, plannedQty: DecValue) {
  const bom = await prisma.bom.findUnique({ where: { id: bomId }, include: { lines: { include: { component: true } } } });
  if (!bom) throw notFound("BOM");
  const out = [];
  for (const l of bom.lines) {
    const perUnit = D(l.qty).div(bom.outputQty);
    const gross = perUnit.mul(plannedQty).mul(D(1).add(D(l.scrapPct).div(100)));
    const stockQty = (await convert(gross, l.unitCode, l.component.unitCode)).toDecimalPlaces(4, Prisma.Decimal.ROUND_UP);
    out.push({ itemId: l.componentItemId, sku: l.component.sku, name: l.component.name, unitCode: l.component.unitCode, bomQty: Number(l.qty), bomUnit: l.unitCode, scrapPct: Number(l.scrapPct), required: stockQty });
  }
  return { bom, lines: out };
}

bomRouter.get(
  "/",
  ah(async (req, res) => {
    const productItemId = typeof req.query.productItemId === "string" ? req.query.productItemId : undefined;
    const rows = await prisma.bom.findMany({
      where: productItemId ? { productItemId } : {},
      include: { product: true, lines: { include: { component: true } } },
      orderBy: [{ product: { sku: "asc" } }, { version: "desc" }],
    });
    ok(res, rows);
  }),
);

bomRouter.get(
  "/:id",
  ah(async (req, res) => {
    const bom = await prisma.bom.findUnique({ where: { id: req.params.id }, include: { product: true, lines: { include: { component: true } } } });
    if (!bom) throw notFound("BOM");
    ok(res, { ...bom, issues: await validateBom(prisma, bom.productItemId, bom.lines) });
  }),
);

bomRouter.get(
  "/:id/explode",
  ah(async (req, res) => {
    const qty = parse(z.object({ qty: z.coerce.number().positive().max(1_000_000) }), req.query).qty;
    const r = await explode(req.params.id, qty);
    ok(res, { bomId: r.bom.id, version: r.bom.version, qty, lines: r.lines });
  }),
);

const bomBody = z.object({
  productItemId: z.string().min(1),
  outputQty: z.number().positive().default(1),
  notes: z.string().max(300).optional(),
  lines: z.array(z.object({ componentItemId: z.string().min(1), qty: z.number(), unitCode: z.string().min(1), scrapPct: z.number().default(0) })).max(200),
});

/** New BOM = next version number for the product, created as DRAFT. */
bomRouter.post(
  "/",
  requirePerm("bom:write"),
  ah(async (req, res) => {
    const b = parse(bomBody, req.body);
    const issues = await validateBom(prisma, b.productItemId, b.lines);
    if (issues.length) throw unprocessable("INVALID_BOM", "BOM failed validation", issues);
    const bom = await prisma.$transaction(async (t) => {
      const last = await t.bom.findFirst({ where: { productItemId: b.productItemId }, orderBy: { version: "desc" } });
      const bom = await t.bom.create({
        data: { productItemId: b.productItemId, version: (last?.version ?? 0) + 1, outputQty: b.outputQty, notes: b.notes, lines: { create: b.lines } },
        include: { lines: true },
      });
      await audit(t, req, "bom.create", "Bom", bom.id, undefined, { version: bom.version, lines: b.lines.length });
      return bom;
    });
    ok(res, bom, 201);
  }),
);

/** Activate a version: re-validates and atomically obsoletes the previously active version. */
bomRouter.post(
  "/:id/activate",
  requirePerm("bom:write"),
  ah(async (req, res) => {
    const bom = await prisma.bom.findUnique({ where: { id: req.params.id }, include: { lines: true } });
    if (!bom) throw notFound("BOM");
    assertTransition("BOM", bom.status, "ACTIVE", BOM_TRANSITIONS);
    const issues = await validateBom(prisma, bom.productItemId, bom.lines);
    if (issues.length) throw unprocessable("INVALID_BOM", "BOM failed validation", issues);
    const r = await prisma.$transaction(async (t) => {
      const prev = await t.bom.findFirst({ where: { productItemId: bom.productItemId, status: "ACTIVE" } });
      if (prev) await t.bom.update({ where: { id: prev.id }, data: { status: "OBSOLETE" } });
      const r = await t.bom.update({ where: { id: bom.id }, data: { status: "ACTIVE" } });
      await audit(t, req, "bom.activate", "Bom", bom.id, { previousActive: prev?.id ?? null }, { version: bom.version });
      return r;
    });
    ok(res, r);
  }),
);

bomRouter.post(
  "/:id/obsolete",
  requirePerm("bom:write"),
  ah(async (req, res) => {
    const bom = await prisma.bom.findUnique({ where: { id: req.params.id } });
    if (!bom) throw notFound("BOM");
    assertTransition("BOM", bom.status, "OBSOLETE", BOM_TRANSITIONS);
    const open = await prisma.workOrder.count({ where: { bomId: bom.id, status: { in: ["PLANNED", "MATERIALS_RESERVED", "RELEASED", "IN_PROGRESS"] } } });
    if (open) throw unprocessable("BOM_IN_USE", `${open} open work orders use this BOM version`);
    const r = await prisma.bom.update({ where: { id: bom.id }, data: { status: "OBSOLETE" } });
    await audit(prisma, req, "bom.obsolete", "Bom", bom.id);
    ok(res, r);
  }),
);

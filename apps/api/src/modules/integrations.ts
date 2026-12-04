import express, { Router } from "express";
import { z } from "zod";
import { audit } from "../lib/audit";
import { authenticate, requirePerm, warehouseScope } from "../lib/auth";
import { badRequest, notFound, unauthorized, unprocessable } from "../lib/errors";
import { ah, ok, parse } from "../lib/http";
import { enqueue } from "../lib/jobs";
import { prisma } from "../lib/prisma";
import { shippingProvider } from "../lib/adapters";
import { markDelivered } from "./dispatch";
import { postGoodsReceipt } from "./purchasing";

export const integrationsRouter = Router();
/** Mounted BEFORE express.json() so the raw body is available for HMAC verification. */
export const webhookRouter = Router();

// ------------------------------------------------------------------ CSV helpers
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQ = false;
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  if (inQ) throw badRequest("CSV has an unterminated quoted field");
  row.push(field);
  if (row.some((f) => f.trim() !== "")) rows.push(row);
  return rows;
}

const esc = (v: unknown) => {
  const s = v === null || v === undefined ? "" : v instanceof Date ? v.toISOString() : String(v);
  // Neutralise spreadsheet formula injection.
  const safe = /^[=+\-@]/.test(s) && isNaN(Number(s)) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
export const toCsv = (header: string[], rows: unknown[][]) => [header.join(","), ...rows.map((r) => r.map(esc).join(","))].join("\n") + "\n";

const importSchemas = {
  items: z.object({
    sku: z.string().regex(/^[A-Z0-9][A-Z0-9\-_.]{1,39}$/), name: z.string().min(2).max(120), type: z.enum(["RAW", "SEMI_FINISHED", "FINISHED"]), unitCode: z.string().min(1),
    standardCost: z.coerce.number().min(0), reorderPoint: z.coerce.number().min(0).default(0), leadTimeDays: z.coerce.number().int().min(0).max(365).default(7), barcode: z.string().optional(),
  }),
  suppliers: z.object({
    code: z.string().regex(/^SUP-[A-Z0-9]{2,10}$/), name: z.string().min(2).max(120), email: z.string().email(), country: z.string().length(2).default("IN"), leadTimeDays: z.coerce.number().int().min(0).max(365).default(7),
  }),
};

integrationsRouter.post(
  "/import/:entity",
  authenticate,
  requirePerm("integration:write"),
  express.text({ type: ["text/csv", "text/plain"], limit: "2mb" }),
  ah(async (req, res) => {
    const entity = req.params.entity as keyof typeof importSchemas;
    const schema = importSchemas[entity];
    if (!schema) throw notFound(`Import type ${entity}`);
    if (entity === "items" && !["ADMIN", "PROCUREMENT_OFFICER"].includes(req.user!.role)) throw unauthorized("Only procurement/admin may import items");
    if (typeof req.body !== "string" || !req.body.trim()) throw badRequest("Send CSV text with Content-Type: text/csv");
    const dryRun = req.query.dryRun === "true";
    const [header, ...rows] = parseCsv(req.body);
    if (rows.length > 5000) throw badRequest("Maximum 5000 rows per import");
    const cols = header.map((h) => h.trim());
    const errors: { row: number; errors: string[] }[] = [];
    const valid: Record<string, unknown>[] = [];
    const units = new Set((await prisma.unit.findMany()).map((u) => u.code));
    rows.forEach((r, idx) => {
      const obj = Object.fromEntries(cols.map((c, i) => [c, r[i]?.trim() === "" ? undefined : r[i]?.trim()]));
      const p = schema.safeParse(obj);
      if (!p.success) return errors.push({ row: idx + 2, errors: p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) });
      if (entity === "items" && !units.has((p.data as { unitCode: string }).unitCode)) return errors.push({ row: idx + 2, errors: [`unitCode: unknown unit`] });
      valid.push(p.data as Record<string, unknown>);
    });
    const keyField = entity === "items" ? "sku" : "code";
    const dupKeys = valid.map((v) => v[keyField]).filter((k, i, a) => a.indexOf(k) !== i);
    if (dupKeys.length) errors.push({ row: 0, errors: [`duplicate ${keyField} in file: ${[...new Set(dupKeys)].join(", ")}`] });
    // All-or-nothing: any invalid row rejects the whole file (re-uploading is idempotent via upsert).
    if (errors.length || dryRun) return ok(res, { entity, dryRun, totalRows: rows.length, valid: valid.length, imported: 0, errors }, errors.length ? 422 : 200);
    let created = 0, updated = 0;
    await prisma.$transaction(async (t) => {
      for (const v of valid) {
        if (entity === "items") {
          const ex = await t.item.findUnique({ where: { sku: v.sku as string } });
          await t.item.upsert({ where: { sku: v.sku as string }, create: v as never, update: { name: v.name as string, standardCost: v.standardCost as number, reorderPoint: v.reorderPoint as number, leadTimeDays: v.leadTimeDays as number } });
          ex ? updated++ : created++;
        } else {
          const ex = await t.supplier.findUnique({ where: { code: v.code as string } });
          await t.supplier.upsert({ where: { code: v.code as string }, create: v as never, update: { name: v.name as string, email: v.email as string, leadTimeDays: v.leadTimeDays as number } });
          ex ? updated++ : created++;
        }
      }
      await audit(t, req, `import.${entity}`, "Import", entity, undefined, { created, updated });
    });
    ok(res, { entity, dryRun, totalRows: rows.length, valid: valid.length, imported: created + updated, created, updated, errors });
  }),
);

integrationsRouter.get(
  "/export/:entity",
  authenticate,
  requirePerm("inventory:read"),
  ah(async (req, res) => {
    let csv: string;
    switch (req.params.entity) {
      case "items": {
        const rows = await prisma.item.findMany({ orderBy: { sku: "asc" } });
        csv = toCsv(["sku", "name", "type", "unitCode", "standardCost", "reorderPoint", "leadTimeDays", "barcode"], rows.map((r) => [r.sku, r.name, r.type, r.unitCode, r.standardCost, r.reorderPoint, r.leadTimeDays, r.barcode]));
        break;
      }
      case "suppliers": {
        const rows = await prisma.supplier.findMany({ orderBy: { code: "asc" } });
        csv = toCsv(["code", "name", "email", "country", "leadTimeDays", "status"], rows.map((r) => [r.code, r.name, r.email, r.country, r.leadTimeDays, r.status]));
        break;
      }
      case "stock": {
        const rows = await prisma.stockBalance.findMany({ where: warehouseScope(req.user!), include: { item: true, warehouse: true } });
        csv = toCsv(["warehouse", "sku", "name", "onHand", "reserved", "available", "unit"], rows.map((r) => [r.warehouse.code, r.item.sku, r.item.name, r.onHand, r.reserved, Number(r.onHand) - Number(r.reserved), r.item.unitCode]));
        break;
      }
      case "ledger": {
        const rows = await prisma.stockLedger.findMany({ where: warehouseScope(req.user!), orderBy: { id: "asc" }, take: 50000 });
        const items = await prisma.item.findMany();
        csv = toCsv(["id", "timestamp", "sku", "type", "qty", "balanceAfter", "refType", "refId", "reason"], rows.map((r) => [r.id, r.createdAt, items.find((i) => i.id === r.itemId)?.sku, r.type, r.qty, r.balanceAfter, r.refType, r.refId, r.reason]));
        break;
      }
      default:
        throw notFound(`Export type ${req.params.entity}`);
    }
    res.setHeader("content-type", "text/csv; charset=utf-8");
    res.setHeader("content-disposition", `attachment; filename="${req.params.entity}-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(csv);
  }),
);

// ------------------------------------------------------------------ EDI-like (X12-inspired, simplified)
/** Export a PO as an 850-style segment document (MOCK format; not certified X12). */
integrationsRouter.get(
  "/edi/purchase-orders/:id",
  authenticate,
  requirePerm("po:read"),
  ah(async (req, res) => {
    const po = await prisma.purchaseOrder.findUnique({ where: { id: req.params.id }, include: { supplier: true, lines: true } });
    if (!po) throw notFound("Purchase order");
    if (req.user!.role === "SUPPLIER" && po.supplierId !== req.user!.supplierId) throw notFound("Purchase order");
    const items = await prisma.item.findMany({ where: { id: { in: po.lines.map((l) => l.itemId) } } });
    const segs = [
      `ISA*SUPPLYSPHERE*${po.supplier.code}*${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`,
      `ST*850*${po.number}`,
      `BEG*00*SA*${po.number}*${po.orderDate.toISOString().slice(0, 10)}`,
      `DTM*002*${po.expectedDate.toISOString().slice(0, 10)}`,
      ...po.lines.map((l) => `PO1*${l.lineNo}*${Number(l.qtyOrdered)}*${items.find((i) => i.id === l.itemId)!.unitCode}*${Number(l.unitPrice)}*VP*${items.find((i) => i.id === l.itemId)!.sku}`),
      `CTT*${po.lines.length}`,
    ];
    segs.push(`SE*${segs.length + 1}*${po.number}`);
    res.type("text/plain").send(segs.join("~\n") + "~\n");
  }),
);

const asnLine = /^LIN\*(\d+)\*([A-Z0-9\-_.]+)\*QTY\*(\d+(?:\.\d+)?)(?:\*REJ\*(\d+(?:\.\d+)?))?(?:\*LOT\*([A-Za-z0-9\-_.]+))?$/;

/** Parse an 856-style ASN into a structured receipt request. Pure & unit-tested. */
export function parseAsn(text: string) {
  const segs = text.split(/~\s*|\n/).map((s) => s.trim()).filter(Boolean);
  const errors: string[] = [];
  const bsn = segs.find((s) => s.startsWith("BSN*"));
  const m = bsn?.match(/^BSN\*([A-Za-z0-9\-_.]+)\*([A-Za-z0-9\-]+)$/);
  if (!m) errors.push("BSN segment missing or malformed (expected BSN*<asnNumber>*<poNumber>)");
  const lines = segs.filter((s) => s.startsWith("LIN*")).map((s, i) => {
    const lm = s.match(asnLine);
    if (!lm) { errors.push(`LIN segment ${i + 1} malformed: ${s}`); return null; }
    return { lineNo: Number(lm[1]), sku: lm[2], qty: Number(lm[3]), rejected: Number(lm[4] ?? 0), lot: lm[5] };
  }).filter(Boolean) as { lineNo: number; sku: string; qty: number; rejected: number; lot?: string }[];
  if (!lines.length) errors.push("ASN has no LIN segments");
  const se = segs.find((s) => s.startsWith("SE*"));
  if (se && Number(se.split("*")[1]) !== segs.length) errors.push(`SE segment count ${se.split("*")[1]} does not match ${segs.length} segments`);
  return { asnNumber: m?.[1], poNumber: m?.[2], lines, errors };
}

/** Import a supplier ASN → posts a goods receipt. The ASN number is the delivery note, so re-sending the same ASN is rejected as a duplicate receipt. */
integrationsRouter.post(
  "/edi/asn",
  authenticate,
  requirePerm("receipt:write"),
  express.text({ type: ["text/plain", "application/edi-x12"], limit: "512kb" }),
  ah(async (req, res) => {
    if (typeof req.body !== "string") throw badRequest("Send the ASN as text/plain");
    const asn = parseAsn(req.body);
    if (asn.errors.length) throw unprocessable("INVALID_EDI", "ASN failed validation", asn.errors);
    const po = await prisma.purchaseOrder.findUnique({ where: { number: asn.poNumber! }, include: { lines: true } });
    if (!po) throw unprocessable("UNKNOWN_PO", `PO ${asn.poNumber} not found`);
    const items = await prisma.item.findMany({ where: { id: { in: po.lines.map((l) => l.itemId) } } });
    const lines = asn.lines.map((l) => {
      const item = items.find((i) => i.sku === l.sku);
      const pl = po.lines.find((x) => x.itemId === item?.id);
      if (!pl) throw unprocessable("ASN_LINE_MISMATCH", `SKU ${l.sku} is not on ${po.number}`);
      return { poLineId: pl.id, qtyReceived: l.qty, qtyRejected: l.rejected, lotNumber: l.lot };
    });
    const receipt = await postGoodsReceipt(req, po.id, { deliveryNote: asn.asnNumber!, lines });
    ok(res, { asnNumber: asn.asnNumber, receipt }, 201);
  }),
);

// ------------------------------------------------------------------ shipping webhook (HMAC verified, deduplicated)
webhookRouter.post(
  "/shipping",
  express.text({ type: "*/*", limit: "64kb" }),
  ah(async (req, res) => {
    const raw = typeof req.body === "string" ? req.body : "";
    if (!shippingProvider.verify(raw, req.header("x-signature"))) throw unauthorized("Invalid webhook signature");
    const body = parse(z.object({ eventId: z.string().min(4), type: z.enum(["shipment.delivered", "shipment.in_transit"]), trackingNumber: z.string().min(5), occurredAt: z.coerce.date() }), JSON.parse(raw));
    const seen = await prisma.integrationEvent.findUnique({ where: { source_eventId: { source: "shipping", eventId: body.eventId } } });
    if (seen) return ok(res, { duplicate: true, eventId: body.eventId });
    const d = await prisma.dispatchOrder.findUnique({ where: { trackingNumber: body.trackingNumber } });
    if (!d) throw notFound("Shipment");
    await prisma.integrationEvent.create({ data: { source: "shipping", eventId: body.eventId, type: body.type, payload: body as never } });
    if (body.type === "shipment.delivered") await markDelivered(d.id, body.occurredAt);
    else await prisma.shipment.updateMany({ where: { dispatchId: d.id }, data: { status: "IN_TRANSIT" } });
    await prisma.integrationEvent.update({ where: { source_eventId: { source: "shipping", eventId: body.eventId } }, data: { processed: true } });
    ok(res, { processed: true, dispatch: d.number });
  }),
);

/** Re-transmit a PO to the supplier API (controlled recovery after a failed job). */
integrationsRouter.post(
  "/supplier/purchase-orders/:id/transmit",
  authenticate,
  requirePerm("po:write"),
  ah(async (req, res) => {
    const po = await prisma.purchaseOrder.findUnique({ where: { id: req.params.id } });
    if (!po) throw notFound("Purchase order");
    if (!["SENT", "ACKNOWLEDGED"].includes(po.status)) throw unprocessable("NOT_SENT", "Only sent POs can be (re)transmitted");
    ok(res, await enqueue("supplier.sendPO", { poId: po.id }, `sendPO:${po.id}`));
  }),
);

integrationsRouter.get(
  "/events",
  authenticate,
  requirePerm("integration:write"),
  ah(async (_req, res) => ok(res, await prisma.integrationEvent.findMany({ orderBy: { createdAt: "desc" }, take: 50 }))),
);

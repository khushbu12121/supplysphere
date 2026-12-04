import { Router } from "express";
import { z } from "zod";
import { audit } from "../lib/audit";
import { assertWarehouseAccess, authenticate, requirePerm } from "../lib/auth";
import { conflict, notFound, unprocessable } from "../lib/errors";
import { ah, ok, parse } from "../lib/http";
import { metrics } from "../lib/logger";
import { nextNumber, prisma, tx } from "../lib/prisma";
import { issueFromLot } from "../lib/stock";
import type { BatchStatus, InspectionResult, LotStatus } from "../generated/prisma/enums";

export const qualityRouter = Router();
qualityRouter.use(authenticate);

/**
 * Batch quality state machine. Inspection result → next batch status.
 *   PENDING_QC --PASS--> PASSED --RELEASE--> RELEASED (dispatchable)
 *        |  \--HOLD--> ON_HOLD --PASS/FAIL--> ...
 *        \--FAIL--> REJECTED (terminal; may be scrapped)
 *   RELEASED --HOLD--> ON_HOLD (quality recall: blocks open dispatches)
 */
export const QC_RULES: Record<BatchStatus, Partial<Record<InspectionResult, BatchStatus>>> = {
  PENDING_QC: { PASS: "PASSED", FAIL: "REJECTED", HOLD: "ON_HOLD" },
  ON_HOLD: { PASS: "PASSED", FAIL: "REJECTED" },
  PASSED: { RELEASE: "RELEASED", HOLD: "ON_HOLD", FAIL: "REJECTED" },
  RELEASED: { HOLD: "ON_HOLD" },
  REJECTED: {},
};

const LOT_STATUS: Record<BatchStatus, LotStatus> = { PENDING_QC: "QUARANTINE", ON_HOLD: "QUARANTINE", PASSED: "QUARANTINE", RELEASED: "AVAILABLE", REJECTED: "REJECTED" };

qualityRouter.get(
  "/inspections",
  requirePerm("inventory:read"),
  ah(async (req, res) => {
    const rows = await prisma.qualityInspection.findMany({ orderBy: { createdAt: "desc" }, take: 100, include: { batch: { select: { batchNumber: true, status: true, warehouseId: true } } } });
    ok(res, req.user!.warehouseIds === null ? rows : rows.filter((r) => req.user!.warehouseIds!.includes(r.batch.warehouseId)));
  }),
);

qualityRouter.post(
  "/batches/:id/inspections",
  requirePerm("quality:inspect"),
  ah(async (req, res) => {
    const b = parse(
      z.object({
        result: z.enum(["PASS", "FAIL", "HOLD", "RELEASE"]),
        sampleSize: z.number().int().min(0).max(100000).default(0),
        defects: z.number().int().min(0).default(0),
        notes: z.string().max(500).optional(),
      }).refine((v) => v.defects <= v.sampleSize, { message: "defects cannot exceed sample size", path: ["defects"] })
        .refine((v) => v.result !== "FAIL" && v.result !== "HOLD" || (v.notes ?? "").trim().length >= 5, { message: "A reason (notes) is required for FAIL or HOLD", path: ["notes"] }),
      req.body,
    );
    const out = await tx(async (t) => {
      const [row] = await t.$queryRaw<{ id: string }[]>`SELECT id FROM "ProductionBatch" WHERE id = ${req.params.id} FOR UPDATE`;
      if (!row) throw notFound("Batch");
      const batch = await t.productionBatch.findUniqueOrThrow({ where: { id: req.params.id } });
      assertWarehouseAccess(req.user!, batch.warehouseId);
      const next = QC_RULES[batch.status][b.result];
      if (!next) throw conflict("INVALID_STATE_TRANSITION", `Inspection result ${b.result} is not allowed for a batch in ${batch.status}`, { allowed: Object.keys(QC_RULES[batch.status]) });
      const insp = await t.qualityInspection.create({ data: { batchId: batch.id, inspectorId: req.user!.id, result: b.result, sampleSize: b.sampleSize, defects: b.defects, notes: b.notes } });
      await t.productionBatch.update({ where: { id: batch.id }, data: { status: next } });
      await t.stockLot.updateMany({ where: { batchId: batch.id }, data: { status: LOT_STATUS[next] } });
      await audit(t, req, `quality.${b.result.toLowerCase()}`, "ProductionBatch", batch.id, { status: batch.status }, { status: next, defects: b.defects });
      metrics.inc(`qc_${b.result.toLowerCase()}`);
      return { inspection: insp, batch: { ...batch, status: next } };
    });
    ok(res, out, 201);
  }),
);

/** Scrap a rejected batch: removes its quantity from stock with a SCRAP ledger entry. */
qualityRouter.post(
  "/batches/:id/scrap",
  requirePerm("quality:inspect"),
  ah(async (req, res) => {
    const out = await tx(async (t) => {
      const batch = await t.productionBatch.findUnique({ where: { id: req.params.id } });
      if (!batch) throw notFound("Batch");
      assertWarehouseAccess(req.user!, batch.warehouseId);
      if (batch.status !== "REJECTED") throw conflict("INVALID_STATE_TRANSITION", "Only REJECTED batches can be scrapped");
      const lot = await t.stockLot.findUnique({ where: { batchId: batch.id } });
      if (!lot || Number(lot.qtyRemaining) <= 0) throw unprocessable("NOTHING_TO_SCRAP", "Batch has no remaining stock");
      const ref = await nextNumber(t, "SCRAP");
      await issueFromLot(t, { lotId: lot.id, qty: lot.qtyRemaining, fromReserved: false, ledgerType: "SCRAP", allowStatus: ["REJECTED"], refType: "Scrap", refId: ref, userId: req.user!.id, reason: `Scrap rejected batch ${batch.batchNumber}` });
      await audit(t, req, "quality.scrap", "ProductionBatch", batch.id, undefined, { qty: lot.qtyRemaining, ref });
      return { reference: ref, qty: lot.qtyRemaining };
    });
    ok(res, out);
  }),
);

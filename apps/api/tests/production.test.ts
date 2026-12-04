import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { balance, call, days, item, ledgerSum, prisma, resetDb, wh } from "./helpers";
import { convert } from "../src/lib/units";

async function createWo(sku: string, qty: number, whCode = "WH-PUNE", who: "planner" | "admin" = "planner") {
  const [i, w] = await Promise.all([item(sku), wh(whCode)]);
  const r = await call(who, "post", "/work-orders", { productItemId: i.id, warehouseId: w.id, qtyPlanned: qty, dueDate: days(7) });
  expect(r.status).toBe(201);
  return r.body.data as { id: string; number: string };
}

async function setFreeStock(sku: string, free: number, whCode = "WH-PUNE") {
  // Bring free stock to an exact level via an admin adjustment (keeps ledger + lots consistent).
  const b = await balance(sku, whCode);
  const delta = free - (b.onHand - b.reserved);
  if (delta === 0) return;
  const [i, w] = await Promise.all([item(sku), wh(whCode)]);
  const r = await call("admin", "post", "/inventory/adjustments", { itemId: i.id, warehouseId: w.id, qtyDelta: delta, reasonCode: "CORRECTION", note: "test fixture: set free stock" });
  expect(r.status).toBe(201);
}

describe("BOM calculations and unit conversions", () => {
  beforeAll(resetDb);

  it("converts units both ways and rejects unknown pairs", async () => {
    expect(Number(await convert(3200, "G", "KG"))).toBe(3.2);
    expect(Number(await convert(1.5, "M", "CM"))).toBe(150);
    await expect(convert(1, "KG", "EA")).rejects.toThrow(/No conversion/);
  });

  it("explodes a BOM with unit conversion and scrap (frame: 3200 G tube + 3% scrap per unit)", async () => {
    const bom = await prisma.bom.findFirstOrThrow({ where: { product: { sku: "SF-FRAME-AL" }, status: "ACTIVE" } });
    const r = await call("planner", "get", `/boms/${bom.id}/explode?qty=10`);
    const tube = r.body.data.lines.find((l: { sku: string }) => l.sku === "RM-ALU-TUBE");
    expect(tube.unitCode).toBe("KG");
    expect(Number(tube.required)).toBeCloseTo(32.96, 4); // 10 × 3.2 KG × 1.03
    const bolts = r.body.data.lines.find((l: { sku: string }) => l.sku === "RM-BOLT-M6");
    expect(Number(bolts.required)).toBe(60);
  });

  it("validates BOMs: self-reference, unit mismatch, non-positive qty, finished-good component", async () => {
    const [fg, tube, bike] = await Promise.all([item("SF-FRAME-AL"), item("RM-ALU-TUBE"), item("FG-EBIKE-CITY")]);
    const r = await call("planner", "post", "/boms", {
      productItemId: fg.id,
      lines: [
        { componentItemId: fg.id, qty: 1, unitCode: "EA" },
        { componentItemId: tube.id, qty: 2, unitCode: "EA" },
        { componentItemId: bike.id, qty: 0, unitCode: "EA" },
      ],
    });
    expect(r.status).toBe(422);
    const codes = r.body.error.details.map((d: { code: string }) => d.code);
    expect(codes).toEqual(expect.arrayContaining(["SELF_REFERENCE", "UNIT_MISMATCH", "NON_POSITIVE_QTY", "FINISHED_AS_COMPONENT"]));
  });

  it("flags an incorrect BOM quantity via cost roll-up (3200 KG instead of 3200 G)", async () => {
    const [frame, tube] = await Promise.all([item("SF-FRAME-AL"), item("RM-ALU-TUBE")]);
    const r = await call("planner", "post", "/boms", { productItemId: frame.id, lines: [{ componentItemId: tube.id, qty: 3200, unitCode: "KG" }] });
    expect(r.status).toBe(422);
    expect(r.body.error.details[0].code).toBe("COST_ROLLUP_ANOMALY");
  });

  it("versions BOMs and activating a new version obsoletes the previous one", async () => {
    const [frame, tube, paint, bolt] = await Promise.all([item("SF-FRAME-AL"), item("RM-ALU-TUBE"), item("RM-PAINT-PWD"), item("RM-BOLT-M6")]);
    const v = await call("planner", "post", "/boms", { productItemId: frame.id, lines: [{ componentItemId: tube.id, qty: 3.1, unitCode: "KG", scrapPct: 2 }, { componentItemId: paint.id, qty: 140, unitCode: "G" }, { componentItemId: bolt.id, qty: 6, unitCode: "EA" }] });
    expect(v.status).toBe(201);
    expect(v.body.data.version).toBe(2);
    expect((await call("planner", "post", `/boms/${v.body.data.id}/activate`)).status).toBe(200);
    const boms = await prisma.bom.findMany({ where: { productItemId: frame.id }, orderBy: { version: "asc" } });
    expect(boms.map((b) => b.status)).toEqual(["OBSOLETE", "ACTIVE"]);
    // DB partial unique index: never two ACTIVE versions
    await expect(prisma.bom.update({ where: { id: boms[0].id }, data: { status: "ACTIVE" } })).rejects.toThrow();
  });
});

describe("CAPSTONE: competing work orders for limited raw material", () => {
  beforeEach(resetDb);

  it("concurrent reservations never over-allocate; ledger stays exact", async () => {
    // Each battery pack WO of 10 needs 10×40×1.005 = 402 cells. Make exactly 1,000 free → only 2 can win.
    await setFreeStock("RM-CELL-21700", 1000);
    const wos = await Promise.all(Array.from({ length: 6 }, () => createWo("SF-BATT-36V", 10)));
    const results = await Promise.all(wos.map((w) => call("planner", "post", `/work-orders/${w.id}/reserve`)));
    const won = results.filter((r) => r.status === 200);
    const lost = results.filter((r) => r.status === 409);
    expect(won).toHaveLength(2);
    expect(lost).toHaveLength(4);
    expect(lost.every((r) => r.body.error.code === "INSUFFICIENT_MATERIAL")).toBe(true);
    expect(lost[0].body.error.details.shortages[0].sku).toBe("RM-CELL-21700");

    const cells = await balance("RM-CELL-21700");
    expect(cells.reserved).toBeLessThanOrEqual(cells.onHand);
    const winners = won.map((r) => r.body.data.id);
    const reservedRows = await prisma.materialReservation.aggregate({ where: { workOrderId: { in: winners }, itemId: (await item("RM-CELL-21700")).id }, _sum: { qtyReserved: true } });
    expect(Number(reservedRows._sum.qtyReserved)).toBe(804);
    expect(cells.onHand - cells.reserved).toBeCloseTo(1000 - 804, 4); // exactly 196 cells still free
    expect(await ledgerSum("RM-CELL-21700")).toBe(cells.onHand);
    // Losers are untouched: still PLANNED with no reservation rows (all-or-nothing).
    for (const r of lost) expect(r.body.error.details).toBeTruthy();
    const planned = await prisma.workOrder.count({ where: { id: { in: wos.map((w) => w.id) }, status: "PLANNED" } });
    expect(planned).toBe(4);
    expect(await prisma.materialReservation.count({ where: { workOrderId: { in: wos.map((w) => w.id) } } })).toBe(2 * 3);
  });

  it("reservation is all-or-nothing across components", async () => {
    await setFreeStock("RM-BMS-36V", 1); // second component is the bottleneck
    const before = await balance("RM-CELL-21700");
    const wo = await createWo("SF-BATT-36V", 5);
    const r = await call("planner", "post", `/work-orders/${wo.id}/reserve`);
    expect(r.status).toBe(409);
    expect(r.body.error.details.shortages.map((s: { sku: string }) => s.sku)).toEqual(["RM-BMS-36V"]);
    expect((await balance("RM-CELL-21700")).reserved).toBe(before.reserved); // cells not left reserved
  });

  it("a single work order cannot be reserved twice by double-clicking", async () => {
    const wo = await createWo("SF-FRAME-AL", 2);
    const [a, b] = await Promise.all([call("planner", "post", `/work-orders/${wo.id}/reserve`), call("planner", "post", `/work-orders/${wo.id}/reserve`)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const r = await prisma.materialReservation.findMany({ where: { workOrderId: wo.id } });
    expect(r).toHaveLength(3);
  });
});

describe("work order lifecycle, consumption and batch traceability", () => {
  beforeAll(resetDb);

  it("runs PLANNED → RESERVED → RELEASED → IN_PROGRESS → output → COMPLETED and releases leftovers", async () => {
    const wo = await createWo("SF-FRAME-AL", 4);
    const tubeBefore = await balance("RM-ALU-TUBE");
    expect((await call("planner", "post", `/work-orders/${wo.id}/start`)).status).toBe(409); // can't skip states
    expect((await call("planner", "post", `/work-orders/${wo.id}/reserve`)).body.data.status).toBe("MATERIALS_RESERVED");
    const tubeReserved = await balance("RM-ALU-TUBE");
    expect(tubeReserved.reserved - tubeBefore.reserved).toBeCloseTo(13.184, 3); // 4 × 3.2 × 1.03
    expect((await call("planner", "post", `/work-orders/${wo.id}/release`)).body.data.status).toBe("RELEASED");
    expect((await call("warehouse", "post", `/work-orders/${wo.id}/start`)).body.data.status).toBe("IN_PROGRESS");

    const out = await call("warehouse", "post", `/work-orders/${wo.id}/output`, { qtyGood: 2, qtyScrap: 1, batchNumber: "BATCH-FRAME-T1" });
    expect(out.status).toBe(201);
    expect(out.body.data.status).toBe("PENDING_QC");
    expect(out.body.data.consumptions.length).toBeGreaterThanOrEqual(3);
    const tubeAfter = await balance("RM-ALU-TUBE");
    expect(tubeReserved.onHand - tubeAfter.onHand).toBeCloseTo(9.888, 3); // 3 units consumed (good + scrap)

    const frames = await prisma.stockLot.findFirstOrThrow({ where: { lotNumber: "BATCH-FRAME-T1" } });
    expect(frames.status).toBe("QUARANTINE");
    expect(Number(frames.qtyRemaining)).toBe(2);

    const done = await call("warehouse", "post", `/work-orders/${wo.id}/complete`);
    expect(done.body.data.status).toBe("COMPLETED");
    const tubeFinal = await balance("RM-ALU-TUBE");
    expect(tubeFinal.reserved).toBeCloseTo(tubeBefore.reserved, 3); // unconsumed reservation released
    expect(await ledgerSum("RM-ALU-TUBE")).toBeCloseTo(tubeFinal.onHand, 4);
  });

  it("blocks over-production beyond plan + 5% and output on non-started orders", async () => {
    const wo = await createWo("SF-FRAME-AL", 2);
    expect((await call("warehouse", "post", `/work-orders/${wo.id}/output`, { qtyGood: 1 })).status).toBe(409);
    await call("planner", "post", `/work-orders/${wo.id}/reserve`);
    await call("planner", "post", `/work-orders/${wo.id}/release`);
    await call("planner", "post", `/work-orders/${wo.id}/start`);
    const r = await call("warehouse", "post", `/work-orders/${wo.id}/output`, { qtyGood: 3 });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe("OVER_PRODUCTION");
  });

  it("traces a finished batch back to raw-material lots, receipts, POs and suppliers", async () => {
    const batch = await prisma.productionBatch.findFirstOrThrow({ where: { batchNumber: "BATCH-FRAME-T1" } });
    const r = await call("quality", "get", `/batches/${batch.id}/trace`);
    expect(r.status).toBe(200);
    const tube = r.body.data.materials.find((m: { item: { sku: string } }) => m.item.sku === "RM-ALU-TUBE");
    expect(tube.goodsReceipt).toMatch(/^GRN-/);
    expect(tube.purchaseOrder).toMatch(/^PO-/);
    expect(tube.supplier.code).toBe("SUP-ALUCO");
    // forward trace from that raw lot reaches the batch
    const lot = await prisma.stockLot.findFirstOrThrow({ where: { lotNumber: tube.lotNumber } });
    const fwd = await call("quality", "get", `/inventory/lots/${lot.id}/trace`);
    expect(fwd.body.data.consumptions.some((c: { batchId: string }) => c.batchId === batch.id)).toBe(true);
  });

  it("consumes raw material FIFO (oldest available lot first)", async () => {
    const bolt = await item("RM-BOLT-M6");
    const w = await wh("WH-PUNE");
    const fifo = await prisma.stockLot.findMany({ where: { itemId: bolt.id, warehouseId: w.id, status: "AVAILABLE", qtyRemaining: { gt: 0 } }, orderBy: [{ receivedAt: "asc" }, { id: "asc" }] });
    const wo = await createWo("SF-FRAME-AL", 1);
    for (const step of ["reserve", "release", "start"]) await call("planner", "post", `/work-orders/${wo.id}/${step}`);
    const out = await call("warehouse", "post", `/work-orders/${wo.id}/output`, { qtyGood: 1 });
    const boltUse = out.body.data.consumptions.filter((c: { itemId: string }) => c.itemId === bolt.id);
    expect(boltUse[0].lotId).toBe(fifo[0].id); // 6 bolts taken from the oldest lot
    expect(boltUse.reduce((s: number, c: { qty: number }) => s + Number(c.qty), 0)).toBe(6);
  });

  it("cancelling a reserved work order returns its materials", async () => {
    const before = await balance("RM-BOLT-M6");
    const wo = await createWo("SF-FRAME-AL", 5);
    await call("planner", "post", `/work-orders/${wo.id}/reserve`);
    expect((await balance("RM-BOLT-M6")).reserved - before.reserved).toBe(30);
    expect((await call("planner", "post", `/work-orders/${wo.id}/cancel`)).body.data.status).toBe("CANCELLED");
    expect((await balance("RM-BOLT-M6")).reserved).toBe(before.reserved);
    expect((await call("planner", "post", `/work-orders/${wo.id}/reserve`)).status).toBe(409);
  });

  it("failed work orders release reservations and can be recovered for the remaining qty", async () => {
    const wo = await createWo("SF-FRAME-AL", 3);
    await call("planner", "post", `/work-orders/${wo.id}/reserve`);
    await call("planner", "post", `/work-orders/${wo.id}/release`);
    await call("planner", "post", `/work-orders/${wo.id}/start`);
    await call("warehouse", "post", `/work-orders/${wo.id}/output`, { qtyGood: 1 });
    expect((await call("warehouse", "post", `/work-orders/${wo.id}/fail`, { reason: "no" })).status).toBe(400);
    const f = await call("warehouse", "post", `/work-orders/${wo.id}/fail`, { reason: "Welding robot fault, cell down" });
    expect(f.body.data.status).toBe("FAILED");
    const res = await prisma.materialReservation.findMany({ where: { workOrderId: wo.id } });
    expect(res.every((r) => r.status !== "ACTIVE")).toBe(true);
    const rec = await call("planner", "post", `/work-orders/${wo.id}/recover`);
    expect(rec.status).toBe(201);
    expect(Number(rec.body.data.qtyPlanned)).toBe(2);
    const recon = await call("admin", "get", "/inventory/reconcile");
    expect(recon.body.data.allOk).toBe(true);
  });

  it("work orders require an active BOM and warehouse access", async () => {
    const tube = await item("RM-ALU-TUBE");
    const w = await wh("WH-PUNE");
    const r = await call("planner", "post", "/work-orders", { productItemId: tube.id, warehouseId: w.id, qtyPlanned: 1, dueDate: days(2) });
    expect(r.body.error.code).toBe("NO_ACTIVE_BOM");
    const pump = await item("FG-PUMP-1HP");
    const wcC = await call("warehouse", "post", "/work-orders", { productItemId: pump.id, warehouseId: (await wh("WH-CHEN")).id, qtyPlanned: 1, dueDate: days(2) });
    expect(wcC.status).toBe(403);
  });
});

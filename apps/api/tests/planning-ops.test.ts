import request from "supertest";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { app, call, days, item, prisma, resetDb, wh } from "./helpers";
import { config } from "../src/config";
import { parseAsn, parseCsv } from "../src/modules/integrations";

describe("planning service integration (Express → FastAPI)", () => {
  beforeAll(resetDb);

  it("runs MRP over live data and returns planned orders with assumptions", async () => {
    const fg = await item("FG-EBIKE-CARGO");
    const r = await call("planner", "post", "/planning/mrp", { horizonDays: 60, demands: [{ itemId: fg.id, qty: 150, dueDate: days(20).slice(0, 10) }] });
    expect(r.status).toBe(200);
    const skus = r.body.data.planned_orders.map((p: { sku: string }) => p.sku);
    expect(skus).toEqual(expect.arrayContaining(["FG-EBIKE-CARGO", "SF-BATT-36V", "RM-CELL-21700"]));
    expect(r.body.data.assumptions.length).toBeGreaterThan(3);
  });

  it("reports the seeded battery-cell shortage for the planned 90-pack work order", async () => {
    const r = await call("planner", "get", "/planning/shortages");
    expect(r.status).toBe(200);
    const cells = r.body.data.shortages.find((s: { sku: string }) => s.sku === "RM-CELL-21700");
    expect(cells).toBeTruthy();
    expect(cells.shortage).toBeGreaterThan(0);
    expect(["CRITICAL", "HIGH", "MEDIUM"]).toContain(cells.severity);
  });

  it("serves reorder points, capacity and a forecast", async () => {
    const rop = await call("procurement", "get", "/planning/reorder-points?serviceLevel=0.95");
    expect(rop.body.data.items.find((i: { sku: string }) => i.sku === "RM-CELL-21700").reorder_point).toBeGreaterThan(0);
    const cap = await call("planner", "get", "/planning/capacity?horizonDays=14");
    expect(cap.body.data.work_centers.map((w: { code: string }) => w.code)).toEqual(expect.arrayContaining(["WC-ASM", "WC-PUMP"]));
    const fg = await item("FG-PUMP-1HP");
    const fc = await call("planner", "get", `/planning/forecast/${fg.id}?periods=3`);
    expect(fc.body.data.forecast).toHaveLength(3);
    expect(fc.body.data.history).toHaveLength(12);
  });

  it.each(["supplier-performance", "inventory-aging", "production-yield", "order-fulfilment", "downtime"])("analytics/%s returns structured JSON", async (ep) => {
    const r = await call("finance", "get", `/analytics/${ep}`);
    expect(r.status).toBe(200);
    expect(typeof r.body.data).toBe("object");
  });

  it("supplier analytics rank the late, high-reject supplier lowest", async () => {
    const r = await call("finance", "get", "/analytics/supplier-performance");
    const rows = r.body.data.suppliers;
    const last = rows[rows.length - 1];
    expect(["BoxWell Packaging (synthetic)", "CellNova Energy (synthetic)", "Sahyadri Motors (synthetic)"]).toContain(last.supplier_name);
    expect(rows[0].grade).toMatch(/[AB]/);
  });

  describe("planning service outage", () => {
    const orig = config.planningUrl;
    afterEach(() => { config.planningUrl = orig; });

    it("degrades gracefully with a safe 503 while transactional APIs keep working", async () => {
      config.planningUrl = "http://127.0.0.1:9"; // nothing listens here
      const r = await call("planner", "post", "/planning/mrp", {});
      expect(r.status).toBe(503);
      expect(r.body.error.code).toBe("DEPENDENCY_UNAVAILABLE");
      expect(JSON.stringify(r.body)).not.toMatch(/ECONNREFUSED|stack/i);
      expect((await call("planner", "get", "/work-orders")).status).toBe(200);
    });
  });
});

describe("Assessment 15 — incident simulations (reproduce → detect → fix → regression)", () => {
  beforeAll(resetDb);

  it("STOCK MISMATCH: an out-of-band DB edit is detected by reconciliation and blocks unsafe issues", async () => {
    const paint = await item("RM-PAINT-PWD");
    const w = await wh("WH-PUNE");
    // Simulate a bad manual hotfix that bumped the balance without a ledger row or lot.
    await prisma.$executeRaw`UPDATE "StockBalance" SET "onHand" = "onHand" + 7 WHERE "itemId" = ${paint.id} AND "warehouseId" = ${w.id}`;
    const inc = await call("admin", "get", "/ops/incidents");
    const sm = inc.body.data.incidents.find((i: { type: string }) => i.type === "STOCK_MISMATCH");
    expect(sm.severity).toBe("HIGH");
    expect(sm.evidence[0]).toMatchObject({ sku: "RM-PAINT-PWD", ledgerDrift: 7, lotDrift: 7 });
    // Attempting to issue more than the lots hold fails loudly instead of corrupting data.
    const lots = await prisma.stockLot.aggregate({ where: { itemId: paint.id, warehouseId: w.id, status: "AVAILABLE" }, _sum: { qtyRemaining: true } });
    const bal = await prisma.stockBalance.findUniqueOrThrow({ where: { itemId_warehouseId: { itemId: paint.id, warehouseId: w.id } } });
    const drain = Number(lots._sum.qtyRemaining) + 1; // balance allows it (+7 phantom), lots cannot
    expect(Number(bal.onHand) - Number(bal.reserved)).toBeGreaterThanOrEqual(drain);
    const r = await call("admin", "post", "/inventory/adjustments", { itemId: paint.id, warehouseId: w.id, qtyDelta: -drain, reasonCode: "CORRECTION", note: "drain beyond lots" });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("STOCK_MISMATCH");
    // Resolution: revert the out-of-band change (documented runbook) → reconciliation is clean again.
    await prisma.$executeRaw`UPDATE "StockBalance" SET "onHand" = "onHand" - 7 WHERE "itemId" = ${paint.id} AND "warehouseId" = ${w.id}`;
    expect((await call("admin", "get", "/inventory/reconcile")).body.data.allOk).toBe(true);
  });

  it("INCORRECT BOM: a unit error slipped in by SQL is flagged by the incident console", async () => {
    const bom = await prisma.bom.findFirstOrThrow({ where: { product: { sku: "SF-FRAME-AL" }, status: "ACTIVE" }, include: { lines: { include: { component: true } } } });
    const tube = bom.lines.find((l) => l.component.sku === "RM-ALU-TUBE")!;
    await prisma.bomLine.update({ where: { id: tube.id }, data: { unitCode: "KG" } }); // 3200 KG per frame!
    const inc = await call("planner", "get", "/ops/incidents");
    const b = inc.body.data.incidents.find((i: { type: string }) => i.type === "INCORRECT_BOM");
    expect(b.severity).toBe("HIGH");
    expect(b.evidence[0].issues[0].code).toBe("COST_ROLLUP_ANOMALY");
    // And reserving against it is impossible (requirement ≫ stock), so no bad consumption happens.
    const wo = await call("planner", "post", "/work-orders", { productItemId: bom.productItemId, warehouseId: (await wh("WH-PUNE")).id, qtyPlanned: 1, dueDate: days(3) });
    expect((await call("planner", "post", `/work-orders/${wo.body.data.id}/reserve`)).body.error.code).toBe("INSUFFICIENT_MATERIAL");
    await prisma.bomLine.update({ where: { id: tube.id }, data: { unitCode: "G" } });
  });

  it("FAILED WORK ORDER and SUPPLIER DELAY are surfaced with evidence", async () => {
    const inc = (await call("admin", "get", "/ops/incidents")).body.data.incidents;
    const failed = inc.find((i: { type: string }) => i.type === "FAILED_WORK_ORDER");
    expect(failed.evidence[0].reason).toMatch(/Winding machine/);
    const delay = inc.find((i: { type: string }) => i.type === "SUPPLIER_DELAY");
    expect(delay.count).toBeGreaterThanOrEqual(1);
    expect(delay.evidence[0].daysLate).toBeGreaterThan(0);
  });

  it("PRODUCTION BACKLOG: overloading a work center raises a backlog incident", async () => {
    const pump = await item("FG-PUMP-1HP");
    const wc = await prisma.workCenter.findUniqueOrThrow({ where: { code: "WC-PUMP" } });
    const w = await wh("WH-CHEN");
    for (let i = 0; i < 3; i++) await prisma.workOrder.create({ data: { number: `WO-BACKLOG-${i}`, productItemId: pump.id, bomId: (await prisma.bom.findFirstOrThrow({ where: { productItemId: pump.id, status: "ACTIVE" } })).id, warehouseId: w.id, workCenterId: wc.id, qtyPlanned: 200, dueDate: new Date(Date.now() - 86400000), createdById: "seed" } });
    const inc = (await call("planner", "get", "/ops/incidents")).body.data.incidents;
    const bl = inc.find((i: { type: string }) => i.type === "PRODUCTION_BACKLOG");
    expect(bl.severity).toBe("MEDIUM");
    expect(bl.evidence[0].workCenter).toBe("WC-PUMP");
    const q = await call("planner", "get", "/work-orders/queue");
    expect(q.body.data.workCenters.find((x: { workCenter: { code: string } }) => x.workCenter.code === "WC-PUMP").status).toBe("BACKLOG");
  });

  it("FLAKY SUPPLIER API: exhausted retries mark the job FAILED; controlled retry recovers", async () => {
    const po = await prisma.purchaseOrder.findFirstOrThrow({ where: { status: "PENDING_APPROVAL", supplier: { code: "SUP-CELLX" } } });
    expect((await call("finance", "post", `/purchase-orders/${po.id}/approve`)).status).toBe(200);
    const sent = await call("procurement", "post", `/purchase-orders/${po.id}/send`);
    expect(sent.body.data.transmission.status).toBe("FAILED"); // supplier endpoint is mock://flaky
    const job = await prisma.jobRecord.findUniqueOrThrow({ where: { dedupeKey: `sendPO:${po.id}` } });
    expect(job.lastError).toMatch(/Simulated upstream timeout/);
    const inc = (await call("admin", "get", "/ops/incidents")).body.data.incidents;
    expect(inc.find((i: { type: string }) => i.type === "FAILED_JOBS").count).toBe(1);
    await prisma.supplier.update({ where: { code: "SUP-CELLX" }, data: { apiEndpoint: null } }); // supplier fixed their endpoint
    const retried = await call("admin", "post", `/ops/jobs/${job.id}/retry`);
    expect(retried.body.data.status).toBe("COMPLETED");
    expect(retried.body.data.attempts).toBe(2);
  });
});

describe("cross-cutting: health, observability, error contract", () => {
  it("health, readiness and metrics", async () => {
    expect((await request(app).get("/health")).body.status).toBe("ok");
    const ready = await request(app).get("/ready");
    expect(ready.status).toBe(200);
    expect(ready.body.checks.database).toBe("ok");
    const m = await request(app).get("/metrics");
    expect(m.text).toContain("http_requests_total");
  });

  it("echoes or generates a correlation id and returns consistent JSON errors", async () => {
    const r = await request(app).get("/api/v1/nope").set("x-request-id", "trace-abc-123");
    expect(r.status).toBe(404);
    expect(r.headers["x-request-id"]).toBe("trace-abc-123");
    expect(r.body.error).toMatchObject({ code: "NOT_FOUND", requestId: "trace-abc-123" });
    const bad = await request(app).post("/api/v1/auth/login").set("content-type", "application/json").send("{not json");
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("MALFORMED_JSON");
  });

  it("paginates list endpoints and caps page size", async () => {
    const r = await call("admin", "get", "/inventory/ledger?page=2&pageSize=5");
    expect(r.body.meta).toMatchObject({ page: 2, pageSize: 5 });
    expect(r.body.data).toHaveLength(5);
    expect((await call("admin", "get", "/inventory/ledger?pageSize=5000")).status).toBe(400);
  });

  it("audit trail is queryable by finance/admin", async () => {
    const r = await call("finance", "get", "/audit?action=wo.&pageSize=10");
    expect(r.status).toBe(200);
    expect(r.body.data.length).toBeGreaterThan(0);
    expect(r.body.data.every((a: { action: string }) => a.action.startsWith("wo."))).toBe(true);
  });

  it("unit: CSV parser handles quotes, commas and CRLF; ASN parser validates segments", () => {
    expect(parseCsv('a,b\r\n"x, y","he said ""hi"""\r\n')).toEqual([["a", "b"], ["x, y", 'he said "hi"']]);
    const asn = parseAsn("BSN*ASN-1*PO-000123~LIN*1*RM-X*QTY*5~SE*9~");
    expect(asn.poNumber).toBe("PO-000123");
    expect(asn.errors[0]).toMatch(/SE segment count/);
  });

  it("role dashboards differ by role", async () => {
    const sup = await call("supplier", "get", "/dashboard");
    expect(sup.body.data.kpis).toHaveProperty("awaitingAck");
    expect(sup.body.data.kpis).not.toHaveProperty("inventoryValue");
    const fin = await call("finance", "get", "/dashboard");
    expect(fin.body.data.kpis.inventoryValue).toBeGreaterThan(0);
  });
});

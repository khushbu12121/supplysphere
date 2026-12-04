import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";
import { app, balance, call, days, item, ledgerSum, prisma, resetDb, wh } from "./helpers";
import { shippingProvider } from "../src/lib/adapters";

/** Top up components so these suites can build extra bikes independent of seed levels. */
async function topUp() {
  const w = await wh("WH-PUNE");
  for (const [sku, qty] of [["SF-FRAME-AL", 40], ["SF-BATT-36V", 40], ["RM-MOTOR-250", 40], ["RM-RIM-26", 80], ["RM-TYRE-26", 80], ["RM-CARTON-L", 40]] as const) {
    const r = await call("admin", "post", "/inventory/adjustments", { itemId: (await item(sku)).id, warehouseId: w.id, qtyDelta: qty, reasonCode: "FOUND", note: "test fixture top-up" });
    expect(r.status).toBe(201);
  }
}

async function produceBatch(qty = 2) {
  const [i, w] = await Promise.all([item("FG-EBIKE-CITY"), wh("WH-PUNE")]);
  const wo = (await call("planner", "post", "/work-orders", { productItemId: i.id, warehouseId: w.id, qtyPlanned: qty, dueDate: days(3) })).body.data;
  for (const s of ["reserve", "release", "start"]) expect((await call("planner", "post", `/work-orders/${wo.id}/${s}`)).status).toBe(200);
  const b = await call("warehouse", "post", `/work-orders/${wo.id}/output`, { qtyGood: qty });
  expect(b.status).toBe(201);
  return b.body.data as { id: string; batchNumber: string };
}
const inspect = (batchId: string, result: string, extra: object = {}) => call("quality", "post", `/quality/batches/${batchId}/inspections`, { result, sampleSize: 2, ...extra });

async function dispatchFor(batchId: string, qty: number) {
  const w = await wh("WH-PUNE");
  const r = await call("warehouse", "post", "/dispatch", { customerName: "Test Customer (synthetic)", shipToAddress: "1 Test Road, Synthetic City", warehouseId: w.id, requestedDate: days(2), lines: [{ batchId, qty }] });
  expect(r.status).toBe(201);
  return r.body.data as { id: string };
}

describe("quality holds and releases", () => {
  beforeAll(async () => { await resetDb(); await topUp(); });

  it("follows PASS → RELEASE, syncing the finished-goods lot status", async () => {
    const b = await produceBatch();
    expect((await inspect(b.id, "RELEASE")).status).toBe(409); // must pass first
    expect((await inspect(b.id, "PASS")).body.data.batch.status).toBe("PASSED");
    expect((await prisma.stockLot.findUniqueOrThrow({ where: { batchId: b.id } })).status).toBe("QUARANTINE");
    expect((await inspect(b.id, "RELEASE")).body.data.batch.status).toBe("RELEASED");
    expect((await prisma.stockLot.findUniqueOrThrow({ where: { batchId: b.id } })).status).toBe("AVAILABLE");
  });

  it("HOLD and FAIL require a reason; FAIL is terminal", async () => {
    const b = await produceBatch();
    expect((await inspect(b.id, "HOLD")).status).toBe(400);
    expect((await inspect(b.id, "HOLD", { notes: "Paint blistering on frame" })).body.data.batch.status).toBe("ON_HOLD");
    expect((await inspect(b.id, "FAIL", { notes: "Blistering confirmed on all samples", defects: 2 })).body.data.batch.status).toBe("REJECTED");
    expect((await inspect(b.id, "PASS")).status).toBe(409);
    expect((await inspect(b.id, "PASS", { defects: 5, sampleSize: 2 })).status).toBe(400);
  });

  it("only quality inspectors may inspect", async () => {
    const b = await prisma.productionBatch.findFirstOrThrow({ where: { status: "PENDING_QC" } });
    expect((await call("warehouse", "post", `/quality/batches/${b.id}/inspections`, { result: "PASS" })).status).toBe(403);
  });

  it("scrapping a rejected batch removes it from stock with a SCRAP ledger entry", async () => {
    const b = await prisma.productionBatch.findFirstOrThrow({ where: { status: "REJECTED", batchNumber: { startsWith: "BATCH-" } }, orderBy: { producedAt: "desc" } });
    const before = await balance("FG-EBIKE-CITY");
    const r = await call("quality", "post", `/quality/batches/${b.id}/scrap`);
    expect(r.status).toBe(200);
    expect(before.onHand - (await balance("FG-EBIKE-CITY")).onHand).toBe(Number(r.body.data.qty));
    expect(await prisma.stockLedger.count({ where: { type: "SCRAP", refId: r.body.data.reference } })).toBe(1);
  });
});

describe("dispatch restrictions and shipping", () => {
  beforeAll(async () => { await resetDb(); await topUp(); });

  it("cannot allocate a batch that is pending QC, on hold or rejected", async () => {
    const pending = await produceBatch(1);
    for (const status of ["PENDING_QC", "ON_HOLD", "REJECTED"]) {
      const b = status === "PENDING_QC" ? pending : await prisma.productionBatch.findFirstOrThrow({ where: { status: status as never, warehouseId: (await wh("WH-PUNE")).id } });
      const d = await dispatchFor(b.id, 1);
      const r = await call("warehouse", "post", `/dispatch/${d.id}/allocate`);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("QUALITY_HOLD");
    }
  });

  it("allocates, ships (mock carrier) and issues stock from the released batch", async () => {
    const b = await produceBatch(3);
    await inspect(b.id, "PASS");
    await inspect(b.id, "RELEASE");
    const before = await balance("FG-EBIKE-CITY");
    const d = await dispatchFor(b.id, 2);
    expect((await call("warehouse", "post", `/dispatch/${d.id}/allocate`)).body.data.status).toBe("ALLOCATED");
    expect((await balance("FG-EBIKE-CITY")).reserved - before.reserved).toBe(2);
    const s = await call("warehouse", "post", `/dispatch/${d.id}/ship`, { carrier: "SANDBOX-EXPRESS" });
    expect(s.status).toBe(200);
    expect(s.body.data.status).toBe("SHIPPED");
    expect(s.body.data.label.mocked).toBe(true);
    expect(s.body.data.trackingNumber).toMatch(/^SBX/);
    const after = await balance("FG-EBIKE-CITY");
    expect(before.onHand - after.onHand).toBe(2);
    expect(after.reserved).toBe(before.reserved);
    expect(await ledgerSum("FG-EBIKE-CITY")).toBe(after.onHand);
    const trace = await call("quality", "get", `/batches/${b.id}/trace`);
    expect(trace.body.data.dispatches[0].status).toBe("SHIPPED");
    const tracking = await call("warehouse", "get", `/dispatch/${d.id}/tracking`);
    expect(tracking.body.data.events[0].status).toBe("LABEL_CREATED");
  });

  it("a quality hold placed after allocation blocks shipping", async () => {
    const b = await produceBatch(2);
    await inspect(b.id, "PASS");
    await inspect(b.id, "RELEASE");
    const d = await dispatchFor(b.id, 2);
    await call("warehouse", "post", `/dispatch/${d.id}/allocate`);
    await inspect(b.id, "HOLD", { notes: "Customer complaint on same lot — recall check" });
    const s = await call("warehouse", "post", `/dispatch/${d.id}/ship`, {});
    expect(s.status).toBe(409);
    expect(s.body.error.code).toBe("QUALITY_HOLD");
    expect((await prisma.dispatchOrder.findUniqueOrThrow({ where: { id: d.id } })).status).toBe("ALLOCATED");
    // cancel releases the finished-goods reservation
    const before = await balance("FG-EBIKE-CITY");
    expect((await call("warehouse", "post", `/dispatch/${d.id}/cancel`)).body.data.status).toBe("CANCELLED");
    expect(before.reserved - (await balance("FG-EBIKE-CITY")).reserved).toBe(2);
  });

  it("two dispatch orders cannot over-allocate the same batch", async () => {
    const b = await produceBatch(3);
    await inspect(b.id, "PASS");
    await inspect(b.id, "RELEASE");
    const d1 = await dispatchFor(b.id, 2);
    const d2 = await dispatchFor(b.id, 2);
    const [r1, r2] = await Promise.all([call("warehouse", "post", `/dispatch/${d1.id}/allocate`), call("warehouse", "post", `/dispatch/${d2.id}/allocate`)]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
  });

  it("shipping webhook: rejects bad signatures, marks delivered, ignores duplicate events", async () => {
    const d = await prisma.dispatchOrder.findFirstOrThrow({ where: { status: "SHIPPED", trackingNumber: { not: null } } });
    const payload = JSON.stringify({ eventId: "evt-0001", type: "shipment.delivered", trackingNumber: d.trackingNumber, occurredAt: new Date().toISOString() });
    const bad = await request(app).post("/api/v1/integrations/webhooks/shipping").set("content-type", "application/json").set("x-signature", "deadbeef").send(payload);
    expect(bad.status).toBe(401);
    const sig = shippingProvider.sign(payload);
    const ok1 = await request(app).post("/api/v1/integrations/webhooks/shipping").set("content-type", "application/json").set("x-signature", sig).send(payload);
    expect(ok1.status).toBe(200);
    expect((await prisma.dispatchOrder.findUniqueOrThrow({ where: { id: d.id } })).status).toBe("DELIVERED");
    const dup = await request(app).post("/api/v1/integrations/webhooks/shipping").set("content-type", "application/json").set("x-signature", sig).send(payload);
    expect(dup.body.data.duplicate).toBe(true);
  });

  it("dispatch state machine rejects invalid transitions", async () => {
    const d = await prisma.dispatchOrder.findFirstOrThrow({ where: { status: "DELIVERED" } });
    expect((await call("warehouse", "post", `/dispatch/${d.id}/cancel`)).status).toBe(409);
    expect((await call("warehouse", "post", `/dispatch/${d.id}/allocate`)).status).toBe(409);
  });
});

describe("integrations: CSV, EDI, scanner", () => {
  beforeAll(resetDb);

  it("CSV import validates every row and is all-or-nothing", async () => {
    const bad = "sku,name,type,unitCode,standardCost\nRM-NEW-1,New part one,RAW,EA,10\nbad sku,x,RAW,EA,-1\nRM-NEW-2,New part two,RAW,PARSEC,5\n";
    const r = await call("procurement", "post", "/integrations/import/items", bad, { "content-type": "text/csv" });
    expect(r.status).toBe(422);
    expect(r.body.data.errors.map((e: { row: number }) => e.row)).toEqual([3, 4]);
    expect(await prisma.item.count({ where: { sku: "RM-NEW-1" } })).toBe(0);
  });

  it("CSV import upserts valid files idempotently and supports dry-run", async () => {
    const good = 'sku,name,type,unitCode,standardCost,leadTimeDays\nRM-NEW-1,"Gasket, nitrile",RAW,EA,12.5,6\nRM-NEW-2,Grease,RAW,KG,300,4\n';
    const dry = await call("procurement", "post", "/integrations/import/items?dryRun=true", good, { "content-type": "text/csv" });
    expect(dry.body.data).toMatchObject({ valid: 2, imported: 0 });
    const a = await call("procurement", "post", "/integrations/import/items", good, { "content-type": "text/csv" });
    expect(a.body.data).toMatchObject({ created: 2, updated: 0 });
    const b = await call("procurement", "post", "/integrations/import/items", good, { "content-type": "text/csv" });
    expect(b.body.data).toMatchObject({ created: 0, updated: 2 });
    expect((await item("RM-NEW-1")).name).toBe("Gasket, nitrile");
  });

  it("CSV export escapes values and neutralises formula injection", async () => {
    await call("procurement", "post", "/suppliers", { code: "SUP-EVIL1", name: "=HYPERLINK(\"x\")", email: "e@evil.example" });
    const r = await call("finance", "get", "/integrations/export/suppliers");
    expect(r.headers["content-type"]).toMatch(/text\/csv/);
    expect(r.text).toContain(`"'=HYPERLINK(""x"")"`);
  });

  it("EDI: exports an 850-style PO and imports an 856-style ASN as a goods receipt (duplicate ASN blocked)", async () => {
    const po = await prisma.purchaseOrder.findFirstOrThrow({ where: { status: "SENT", supplier: { code: "SUP-ALUCO" } }, include: { lines: true } });
    const edi = await call("procurement", "get", `/integrations/edi/purchase-orders/${po.id}`);
    expect(edi.text).toMatch(/^ISA\*SUPPLYSPHERE\*SUP-ALUCO/);
    expect(edi.text).toContain(`BEG*00*SA*${po.number}`);
    const asn = `ISA*SUP-ALUCO*SUPPLYSPHERE*20261204~\nBSN*ASN-77001*${po.number}~\nLIN*1*RM-ALU-TUBE*QTY*100*REJ*2*LOT*HEAT-A1~\nSE*4~`;
    const r = await call("warehouse", "post", "/integrations/edi/asn", asn, { "content-type": "text/plain" });
    expect(r.status).toBe(201);
    expect(r.body.data.receipt.deliveryNote).toBe("ASN-77001");
    const again = await call("warehouse", "post", "/integrations/edi/asn", asn, { "content-type": "text/plain" });
    expect(again.body.error.code).toBe("DUPLICATE_RECEIPT");
    const malformed = await call("warehouse", "post", "/integrations/edi/asn", "BSN*broken\nLIN*x", { "content-type": "text/plain" });
    expect(malformed.status).toBe(422);
    expect(malformed.body.error.code).toBe("INVALID_EDI");
  });

  it("barcode/QR scan resolves items, lots, batches and POs", async () => {
    const i = await item("RM-MOTOR-250");
    expect((await call("warehouse", "get", `/master/scan/${i.barcode}`)).body.data.kind).toBe("ITEM");
    const lot = await prisma.stockLot.findFirstOrThrow({ where: { sourceType: "GOODS_RECEIPT", warehouseId: (await wh("WH-PUNE")).id } });
    expect((await call("warehouse", "get", `/master/scan/${lot.lotNumber}`)).body.data.kind).toBe("LOT");
    const b = await prisma.productionBatch.findFirstOrThrow();
    expect((await call("quality", "get", `/master/scan/${b.batchNumber}`)).body.data.kind).toBe("BATCH");
    expect((await call("warehouse", "get", "/master/scan/NOPE-404")).status).toBe(404);
  });
});

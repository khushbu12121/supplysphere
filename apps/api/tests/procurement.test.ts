import { beforeAll, describe, expect, it } from "vitest";
import { balance, call, days, item, ledgerSum, prisma, resetDb, wh } from "./helpers";

async function newPo(lines: [string, number, number][], who: "procurement" | "buyer2" = "procurement", supplierCode = "SUP-ALUCO") {
  const s = await prisma.supplier.findUniqueOrThrow({ where: { code: supplierCode } });
  const w = await wh("WH-PUNE");
  const ls = await Promise.all(lines.map(async ([sku, q, p]) => ({ itemId: (await item(sku)).id, qtyOrdered: q, unitPrice: p })));
  return call(who, "post", "/purchase-orders", { supplierId: s.id, warehouseId: w.id, expectedDate: days(10), lines: ls });
}

async function sentPo(lines: [string, number, number][]) {
  const po = (await newPo(lines)).body.data;
  await call("procurement", "post", `/purchase-orders/${po.id}/submit`);
  const ap = await call("finance", "post", `/purchase-orders/${po.id}/approve`);
  expect(ap.status).toBe(200);
  const sent = await call("procurement", "post", `/purchase-orders/${po.id}/send`);
  expect(sent.status).toBe(200);
  return (await call("procurement", "get", `/purchase-orders/${po.id}`)).body.data;
}

describe("suppliers", () => {
  beforeAll(resetDb);

  it("creates a supplier and rejects duplicates and invalid input", async () => {
    const body = { code: "SUP-TEST1", name: "Test Metals (synthetic)", email: "x@test.example", leadTimeDays: 9 };
    expect((await call("procurement", "post", "/suppliers", body)).status).toBe(201);
    const dup = await call("procurement", "post", "/suppliers", body);
    expect(dup.status).toBe(409);
    const bad = await call("procurement", "post", "/suppliers", { ...body, code: "bad code", email: "nope" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.details.map((d: { path: string }) => d.path)).toEqual(expect.arrayContaining(["code", "email"]));
  });

  it("lists with search, pagination and performance metrics", async () => {
    const r = await call("procurement", "get", "/suppliers?q=alloys&pageSize=5");
    expect(r.status).toBe(200);
    expect(r.body.meta).toMatchObject({ page: 1, pageSize: 5 });
    expect(r.body.data[0].code).toBe("SUP-ALUCO");
    expect(r.body.data[0].performance.orders).toBeGreaterThan(0);
  });

  it("supplier portal users only see their own supplier", async () => {
    const r = await call("supplier", "get", "/suppliers");
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0].code).toBe("SUP-ALUCO");
    const other = await prisma.supplier.findUniqueOrThrow({ where: { code: "SUP-CELLX" } });
    expect((await call("supplier", "get", `/suppliers/${other.id}`)).status).toBe(403);
  });
});

describe("purchase orders", () => {
  beforeAll(resetDb);

  it("creates a multi-line PO with computed total in DRAFT", async () => {
    const r = await newPo([["RM-ALU-TUBE", 100, 300], ["RM-STEEL-SHT", 50, 80]]);
    expect(r.status).toBe(201);
    expect(r.body.data.status).toBe("DRAFT");
    expect(r.body.data.totalAmount).toBe(34000);
    expect(r.body.data.lines).toHaveLength(2);
    expect(r.body.data.number).toMatch(/^PO-\d{6}$/);
  });

  it("rejects invalid POs: blocked supplier, finished goods, duplicate lines, empty lines", async () => {
    expect((await newPo([["RM-CARTON-L", 10, 1]], "procurement", "SUP-PACK2")).body.error.code).toBe("SUPPLIER_BLOCKED");
    expect((await newPo([["FG-EBIKE-CITY", 1, 1]])).body.error.code).toBe("INVALID_ITEM_TYPE");
    expect((await newPo([["RM-ALU-TUBE", 1, 1], ["RM-ALU-TUBE", 2, 1]])).body.error.code).toBe("DUPLICATE_LINE");
    expect((await newPo([])).status).toBe(400);
    expect((await newPo([["RM-ALU-TUBE", -5, 1]])).status).toBe(400);
  });

  it("enforces approval limits and segregation of duties", async () => {
    const big = (await newPo([["RM-ALU-TUBE", 500, 300]], "buyer2")).body.data; // 150,000
    await call("buyer2", "post", `/purchase-orders/${big.id}/submit`);
    const self = await call("buyer2", "post", `/purchase-orders/${big.id}/approve`);
    expect(self.status).toBe(403);
    expect(self.body.error.message).toMatch(/Segregation of duties/);
    // procurement officer limit 250k → may approve a 150k PO created by someone else
    expect((await call("procurement", "post", `/purchase-orders/${big.id}/approve`)).status).toBe(200);

    const huge = (await newPo([["RM-ALU-TUBE", 1000, 300]], "buyer2")).body.data; // 300,000
    await call("buyer2", "post", `/purchase-orders/${huge.id}/submit`);
    const over = await call("procurement", "post", `/purchase-orders/${huge.id}/approve`);
    expect(over.status).toBe(403);
    expect(over.body.error.message).toMatch(/approval limit/);
    expect((await call("finance", "post", `/purchase-orders/${huge.id}/approve`)).status).toBe(200);
    const audit = await prisma.auditLog.findFirst({ where: { entityId: huge.id, action: "po.approved" } });
    expect(audit).not.toBeNull();
  });

  it("validates status transitions on the backend", async () => {
    const po = (await newPo([["RM-STEEL-SHT", 10, 80]])).body.data;
    const r = await call("finance", "post", `/purchase-orders/${po.id}/approve`); // still DRAFT
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("INVALID_STATE_TRANSITION");
    expect((await call("procurement", "post", `/purchase-orders/${po.id}/send`)).status).toBe(409);
  });

  it("sending transmits to the supplier API mock via an idempotent job", async () => {
    const po = await sentPo([["RM-ALU-TUBE", 20, 300]]);
    expect(po.status).toBe("SENT");
    const job = await prisma.jobRecord.findUniqueOrThrow({ where: { dedupeKey: `sendPO:${po.id}` } });
    expect(job.status).toBe("COMPLETED");
    expect(po.promisedDate).toBeTruthy();
    // retransmit is deduplicated: same job record, no second transmission
    const again = await call("procurement", "post", `/integrations/supplier/purchase-orders/${po.id}/transmit`);
    expect(again.body.data.id).toBe(job.id);
  });

  it("supplier portal: sees only its sent POs and can acknowledge with a promised date", async () => {
    const list = await call("supplier", "get", "/purchase-orders?pageSize=100");
    const sup = await prisma.supplier.findUniqueOrThrow({ where: { code: "SUP-ALUCO" } });
    expect(list.body.data.every((p: { supplierId: string; status: string }) => p.supplierId === sup.id && !["DRAFT", "PENDING_APPROVAL", "APPROVED"].includes(p.status))).toBe(true);
    const po = await sentPo([["RM-PAINT-PWD", 5, 540]]);
    const ack = await call("supplier", "post", `/purchase-orders/${po.id}/acknowledge`, { promisedDate: days(12) });
    expect(ack.status).toBe(200);
    expect(ack.body.data.status).toBe("ACKNOWLEDGED");
    const draft = (await newPo([["RM-ALU-TUBE", 1, 1]])).body.data;
    expect((await call("supplier", "get", `/purchase-orders/${draft.id}`)).status).toBe(404);
    const otherPo = await prisma.purchaseOrder.findFirstOrThrow({ where: { supplier: { code: "SUP-CELLX" } } });
    expect((await call("supplier", "get", `/purchase-orders/${otherPo.id}`)).status).toBe(404);
  });
});

describe("goods receipt and inventory ledger", () => {
  beforeAll(resetDb);

  it("posts a receipt: lots + ledger + balance + PO status", async () => {
    const before = await balance("RM-ALU-TUBE");
    const po = await sentPo([["RM-ALU-TUBE", 100, 300], ["RM-STEEL-SHT", 40, 80]]);
    const r = await call("warehouse", "post", `/purchase-orders/${po.id}/receipts`, {
      deliveryNote: "DN-TEST-001",
      lines: [{ poLineId: po.lines[0].id, qtyReceived: 60, qtyRejected: 2, lotNumber: "HEAT-7781" }, { poLineId: po.lines[1].id, qtyReceived: 40 }],
    });
    expect(r.status).toBe(201);
    expect(r.body.data.number).toMatch(/^GRN-/);
    const after = await balance("RM-ALU-TUBE");
    expect(after.onHand - before.onHand).toBe(60); // rejected qty never enters stock
    expect(await ledgerSum("RM-ALU-TUBE")).toBe(after.onHand);
    const lot = await prisma.stockLot.findFirstOrThrow({ where: { lotNumber: "HEAT-7781" } });
    expect(Number(lot.qtyRemaining)).toBe(60);
    const updated = await call("procurement", "get", `/purchase-orders/${po.id}`);
    expect(updated.body.data.status).toBe("PARTIALLY_RECEIVED");
  });

  it("prevents duplicate goods receipts for the same delivery note", async () => {
    const po = await sentPo([["RM-STEEL-SHT", 30, 80]]);
    const body = { deliveryNote: "DN-DUP-1", lines: [{ poLineId: po.lines[0].id, qtyReceived: 10 }] };
    expect((await call("warehouse", "post", `/purchase-orders/${po.id}/receipts`, body)).status).toBe(201);
    const before = await balance("RM-STEEL-SHT");
    const dup = await call("warehouse", "post", `/purchase-orders/${po.id}/receipts`, body);
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("DUPLICATE_RECEIPT");
    expect((await balance("RM-STEEL-SHT")).onHand).toBe(before.onHand);
  });

  it("replays the original response for a retried Idempotency-Key", async () => {
    const po = await sentPo([["RM-STEEL-SHT", 30, 80]]);
    const body = { deliveryNote: "DN-IDEM-1", lines: [{ poLineId: po.lines[0].id, qtyReceived: 5 }] };
    const h = { "Idempotency-Key": "grn-retry-key-0001" };
    const a = await call("warehouse", "post", `/purchase-orders/${po.id}/receipts`, body, h);
    const b = await call("warehouse", "post", `/purchase-orders/${po.id}/receipts`, body, h);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.headers["idempotent-replayed"]).toBe("true");
    expect(b.body.data.id).toBe(a.body.data.id);
    expect(await prisma.goodsReceipt.count({ where: { poId: po.id } })).toBe(1);
  });

  it("concurrent duplicate submissions create exactly one receipt", async () => {
    const po = await sentPo([["RM-BOLT-M6", 1000, 3]]);
    const before = await balance("RM-BOLT-M6");
    const body = { deliveryNote: "DN-RACE-1", lines: [{ poLineId: po.lines[0].id, qtyReceived: 500 }] };
    const results = await Promise.all(Array.from({ length: 5 }, () => call("warehouse", "post", `/purchase-orders/${po.id}/receipts`, body)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(4);
    expect((await balance("RM-BOLT-M6")).onHand - before.onHand).toBe(500);
  });

  it("blocks over-receipt beyond the ordered quantity", async () => {
    const po = await sentPo([["RM-PAINT-PWD", 10, 540]]);
    const r = await call("warehouse", "post", `/purchase-orders/${po.id}/receipts`, { deliveryNote: "DN-OVER-1", lines: [{ poLineId: po.lines[0].id, qtyReceived: 11 }] });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe("OVER_RECEIPT");
    expect(await prisma.goodsReceipt.count({ where: { poId: po.id } })).toBe(0); // whole transaction rolled back
  });

  it("enforces warehouse-level access on receiving", async () => {
    const po = await sentPo([["RM-PAINT-PWD", 10, 540]]); // Pune PO
    const r = await call("warehouseChennai", "post", `/purchase-orders/${po.id}/receipts`, { deliveryNote: "DN-SCOPE-1", lines: [{ poLineId: po.lines[0].id, qtyReceived: 1 }] });
    expect(r.status).toBe(403);
  });

  it("stock adjustments are reasoned, audited, threshold-limited and cannot dip into reserved stock", async () => {
    const i = await item("RM-HARNESS");
    const w = await wh("WH-PUNE");
    const noReason = await call("warehouse", "post", "/inventory/adjustments", { itemId: i.id, warehouseId: w.id, qtyDelta: -2, reasonCode: "DAMAGE", note: "" });
    expect(noReason.status).toBe(400);
    const big = await call("warehouse", "post", "/inventory/adjustments", { itemId: i.id, warehouseId: w.id, qtyDelta: -500, reasonCode: "CYCLE_COUNT", note: "big count variance" });
    expect(big.status).toBe(403);
    const okAdj = await call("warehouse", "post", "/inventory/adjustments", { itemId: i.id, warehouseId: w.id, qtyDelta: -3, reasonCode: "DAMAGE", note: "Cable crushed by forklift" });
    expect(okAdj.status).toBe(201);
    expect(await prisma.auditLog.count({ where: { action: "stock.adjust" } })).toBeGreaterThan(0);
    const b = await balance("RM-HARNESS");
    const free = b.onHand - b.reserved;
    const tooMuch = await call("admin", "post", "/inventory/adjustments", { itemId: i.id, warehouseId: w.id, qtyDelta: -(free + 1), reasonCode: "CORRECTION", note: "attempt to remove reserved stock" });
    expect(tooMuch.status).toBe(409);
    expect(await ledgerSum("RM-HARNESS")).toBe((await balance("RM-HARNESS")).onHand);
  });

  it("the stock ledger is append-only at the database level", async () => {
    const row = await prisma.stockLedger.findFirstOrThrow();
    await expect(prisma.stockLedger.update({ where: { id: row.id }, data: { qty: 999 } })).rejects.toThrow(/append-only/);
    await expect(prisma.stockLedger.delete({ where: { id: row.id } })).rejects.toThrow(/append-only/);
  });

  it("database CHECK constraints refuse negative stock even if application checks are bypassed", async () => {
    const i = await item("RM-RIM-26");
    await expect(prisma.$executeRaw`UPDATE "StockBalance" SET "onHand" = -1 WHERE "itemId" = ${i.id}`).rejects.toThrow();
    await expect(prisma.$executeRaw`UPDATE "StockBalance" SET reserved = "onHand" + 1 WHERE "itemId" = ${i.id}`).rejects.toThrow();
  });

  it("whole-store reconciliation holds after all of the above", async () => {
    const r = await call("finance", "get", "/inventory/reconcile");
    expect(r.body.data.allOk).toBe(true);
    expect(r.body.data.mismatches).toHaveLength(0);
  });
});

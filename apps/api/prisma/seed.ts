/**
 * Synthetic seed data for SupplySphere (no real people, companies or credentials).
 * Scenario: "Voltara Mobility" builds e-bikes and 1HP water pumps in two plants.
 * All stock movements go through the inventory engine so the ledger reconciles.
 *
 * Demo password for every seeded user: SupplySphere@2026
 */
import "dotenv/config";
import bcrypt from "bcryptjs";
import { loadAuthUser } from "../src/lib/auth";
import { prisma, tx } from "../src/lib/prisma";
import { issueFromLot, receiveIntoLot } from "../src/lib/stock";
import { reserveMaterials, recordOutput, simpleTransition } from "../src/modules/production";
import type { Role } from "../src/generated/prisma/enums";

const DAY = 86400000;
const ago = (d: number, h = 10) => new Date(Date.now() - d * DAY + (h - 10) * 3600000);
const ahead = (d: number) => new Date(Date.now() + d * DAY);
export const DEMO_PASSWORD = "SupplySphere@2026";

async function wipe() {
  // TRUNCATE bypasses the append-only row triggers (intended for dev/test reset only).
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`);
}

export async function seed({ quiet = false } = {}) {
  const log = (m: string) => !quiet && console.log(m);
  await wipe();

  // ------------------------------------------------------------------ plants, warehouses, units
  const pune = await prisma.plant.create({ data: { code: "PLT-PUNE", name: "Pune Assembly Plant" } });
  const chennai = await prisma.plant.create({ data: { code: "PLT-CHEN", name: "Chennai Components Plant" } });
  const whP = await prisma.warehouse.create({ data: { code: "WH-PUNE", name: "Pune Main Warehouse", plantId: pune.id, bins: { create: ["RM-A01", "RM-A02", "RM-B01", "WIP-01", "FG-01", "FG-02", "QC-HOLD"].map((code) => ({ code, zone: code.split("-")[0] })) } } });
  const whC = await prisma.warehouse.create({ data: { code: "WH-CHEN", name: "Chennai Warehouse", plantId: chennai.id, bins: { create: ["RM-01", "RM-02", "FG-01", "QC-HOLD"].map((code) => ({ code, zone: code.split("-")[0] })) } } });
  await prisma.unit.createMany({ data: [["EA", "Each"], ["KG", "Kilogram"], ["G", "Gram"], ["M", "Metre"], ["CM", "Centimetre"], ["L", "Litre"], ["ML", "Millilitre"]].map(([code, name]) => ({ code, name })) });
  await prisma.unitConversion.createMany({ data: [{ fromUnit: "KG", toUnit: "G", factor: 1000 }, { fromUnit: "M", toUnit: "CM", factor: 100 }, { fromUnit: "L", toUnit: "ML", factor: 1000 }] });
  const wc = {
    weld: await prisma.workCenter.create({ data: { code: "WC-WELD", name: "Frame Welding Cell", plantId: pune.id, ratePerHour: 8, hoursPerDay: 16, efficiency: 0.85 } }),
    batt: await prisma.workCenter.create({ data: { code: "WC-BATT", name: "Battery Pack Line", plantId: pune.id, ratePerHour: 10, hoursPerDay: 16, efficiency: 0.9 } }),
    asm: await prisma.workCenter.create({ data: { code: "WC-ASM", name: "Final Assembly Line", plantId: pune.id, ratePerHour: 6, hoursPerDay: 16, efficiency: 0.85 } }),
    pump: await prisma.workCenter.create({ data: { code: "WC-PUMP", name: "Pump Assembly", plantId: chennai.id, ratePerHour: 12, hoursPerDay: 8, efficiency: 0.8 } }),
  };

  // ------------------------------------------------------------------ items
  const itemDefs: [string, string, "RAW" | "SEMI_FINISHED" | "FINISHED", string, number, number, number, number][] = [
    // sku, name, type, unit, cost, reorderPoint, safetyStock, leadTime
    ["RM-ALU-TUBE", "Aluminium 6061 tube", "RAW", "KG", 310, 150, 40, 12],
    ["RM-STEEL-SHT", "Cold-rolled steel sheet 2mm", "RAW", "KG", 78, 200, 50, 8],
    ["RM-RIM-26", "Alloy wheel rim 26in", "RAW", "EA", 640, 60, 20, 10],
    ["RM-TYRE-26", "Tyre 26x2.1 puncture resistant", "RAW", "EA", 420, 60, 20, 7],
    ["RM-CELL-21700", "Li-ion cell 21700 4.8Ah", "RAW", "EA", 210, 1200, 400, 21],
    ["RM-BMS-36V", "Battery management board 36V", "RAW", "EA", 950, 30, 10, 14],
    ["RM-MOTOR-250", "Hub motor 250W", "RAW", "EA", 5200, 20, 6, 18],
    ["RM-PAINT-PWD", "Powder coat paint, graphite", "RAW", "KG", 540, 20, 5, 6],
    ["RM-BOLT-M6", "Bolt M6x20 zinc", "RAW", "EA", 3.5, 2000, 500, 5],
    ["RM-HARNESS", "Wiring harness cable", "RAW", "M", 48, 300, 80, 9],
    ["RM-CARTON-L", "Shipping carton, large", "RAW", "EA", 160, 80, 20, 4],
    ["RM-PUMP-HSG", "Cast iron pump housing", "RAW", "EA", 1450, 25, 8, 15],
    ["RM-IMPELLER", "Brass impeller 1HP", "RAW", "EA", 820, 25, 8, 12],
    ["RM-CU-WIRE", "Enamelled copper wire", "RAW", "KG", 980, 40, 10, 10],
    ["RM-SEAL-KIT", "Mechanical seal kit", "RAW", "EA", 260, 40, 10, 7],
    ["SF-FRAME-AL", "Welded aluminium frame (painted)", "SEMI_FINISHED", "EA", 1600, 10, 4, 3],
    ["SF-BATT-36V", "Battery pack 36V 14Ah", "SEMI_FINISHED", "EA", 11200, 10, 4, 2],
    ["FG-EBIKE-CITY", "VoltRide City e-bike", "FINISHED", "EA", 26500, 0, 0, 2],
    ["FG-EBIKE-CARGO", "VoltRide Cargo e-bike", "FINISHED", "EA", 41000, 0, 0, 3],
    ["FG-PUMP-1HP", "AquaMax 1HP monoblock pump", "FINISHED", "EA", 5600, 0, 0, 2],
  ];
  const I: Record<string, { id: string; unitCode: string }> = {};
  for (const [i, [sku, name, type, unitCode, cost, rop, ss, lt]] of itemDefs.entries()) {
    I[sku] = await prisma.item.create({ data: { sku, name, type, unitCode, standardCost: cost, reorderPoint: rop, safetyStock: ss, leadTimeDays: lt, barcode: `890${String(100000000 + i * 7919).slice(0, 9)}` } });
  }

  // ------------------------------------------------------------------ BOMs (note G vs KG on the frame → unit conversion)
  const bom = async (sku: string, version: number, status: "ACTIVE" | "OBSOLETE", lines: [string, number, string, number?][], notes?: string) =>
    prisma.bom.create({ data: { productItemId: I[sku].id, version, status, notes, lines: { create: lines.map(([c, qty, unitCode, scrapPct]) => ({ componentItemId: I[c].id, qty, unitCode, scrapPct: scrapPct ?? 0 })) } } });
  await bom("SF-FRAME-AL", 1, "ACTIVE", [["RM-ALU-TUBE", 3200, "G", 3], ["RM-PAINT-PWD", 150, "G", 5], ["RM-BOLT-M6", 6, "EA"]], "Tube quantity in grams; stocked in KG");
  await bom("SF-BATT-36V", 1, "ACTIVE", [["RM-CELL-21700", 40, "EA", 0.5], ["RM-BMS-36V", 1, "EA"], ["RM-HARNESS", 150, "CM"]]);
  await bom("FG-EBIKE-CITY", 1, "OBSOLETE", [["SF-FRAME-AL", 1, "EA"], ["SF-BATT-36V", 1, "EA"], ["RM-RIM-26", 2, "EA"], ["RM-TYRE-26", 2, "EA"], ["RM-MOTOR-250", 1, "EA"], ["RM-BOLT-M6", 20, "EA"]], "v1 — no carton, superseded");
  await bom("FG-EBIKE-CITY", 2, "ACTIVE", [["SF-FRAME-AL", 1, "EA"], ["SF-BATT-36V", 1, "EA"], ["RM-RIM-26", 2, "EA"], ["RM-TYRE-26", 2, "EA", 1], ["RM-MOTOR-250", 1, "EA"], ["RM-HARNESS", 2, "M"], ["RM-BOLT-M6", 24, "EA", 2], ["RM-CARTON-L", 1, "EA"]]);
  await bom("FG-EBIKE-CARGO", 1, "ACTIVE", [["SF-FRAME-AL", 1, "EA"], ["SF-BATT-36V", 2, "EA"], ["RM-RIM-26", 2, "EA"], ["RM-TYRE-26", 2, "EA"], ["RM-MOTOR-250", 1, "EA"], ["RM-STEEL-SHT", 4, "KG", 4], ["RM-BOLT-M6", 36, "EA", 2], ["RM-CARTON-L", 1, "EA"]]);
  await bom("FG-PUMP-1HP", 1, "ACTIVE", [["RM-PUMP-HSG", 1, "EA"], ["RM-IMPELLER", 1, "EA"], ["RM-CU-WIRE", 1.2, "KG", 2], ["RM-SEAL-KIT", 1, "EA"], ["RM-BOLT-M6", 8, "EA"], ["RM-CARTON-L", 1, "EA"]]);

  // ------------------------------------------------------------------ suppliers
  const supDefs = [
    ["SUP-ALUCO", "Deccan Alloys Pvt Ltd (synthetic)", "orders@deccan-alloys.example", 12, "ACTIVE", null],
    ["SUP-CELLX", "CellNova Energy (synthetic)", "supply@cellnova.example", 21, "ACTIVE", "mock://flaky"],
    ["SUP-MOTO3", "Sahyadri Motors (synthetic)", "sales@sahyadri-motors.example", 18, "ACTIVE", null],
    ["SUP-WHEEL", "RimRoad Components (synthetic)", "po@rimroad.example", 10, "ACTIVE", null],
    ["SUP-FAST1", "BoltMart Fasteners (synthetic)", "orders@boltmart.example", 5, "ON_HOLD", null],
    ["SUP-CAST7", "Coromandel Castings (synthetic)", "po@coromandel-cast.example", 15, "ACTIVE", null],
    ["SUP-PACK2", "BoxWell Packaging (synthetic)", "hello@boxwell.example", 4, "BLOCKED", null],
  ] as const;
  const S: Record<string, string> = {};
  for (const [code, name, email, lt, status, api] of supDefs) {
    S[code] = (await prisma.supplier.create({ data: { code, name, email, leadTimeDays: lt, status, apiEndpoint: api, phone: "+91-20-5550-0000" } })).id;
  }

  // ------------------------------------------------------------------ users
  const hash = await bcrypt.hash(DEMO_PASSWORD, 10);
  const userDefs: [string, string, Role, number, string[], string | null][] = [
    ["admin@supplysphere.test", "Aarav Admin", "ADMIN", 0, [], null],
    ["procurement@supplysphere.test", "Priya Procurement", "PROCUREMENT_OFFICER", 250000, [whP.id, whC.id], null],
    ["buyer2@supplysphere.test", "Rohan Buyer", "PROCUREMENT_OFFICER", 100000, [whP.id], null],
    ["finance@supplysphere.test", "Farah Finance", "FINANCE_OFFICER", 5000000, [], null],
    ["warehouse@supplysphere.test", "Vikram Warehouse (Pune)", "WAREHOUSE_OPERATOR", 0, [whP.id], null],
    ["warehouse.chennai@supplysphere.test", "Meena Warehouse (Chennai)", "WAREHOUSE_OPERATOR", 0, [whC.id], null],
    ["planner@supplysphere.test", "Kabir Planner", "PRODUCTION_PLANNER", 0, [whP.id, whC.id], null],
    ["quality@supplysphere.test", "Ishita Quality", "QUALITY_INSPECTOR", 0, [whP.id, whC.id], null],
    ["supplier@supplysphere.test", "Deccan Alloys Portal User", "SUPPLIER", 0, [], S["SUP-ALUCO"]],
  ];
  const U: Record<string, string> = {};
  for (const [email, name, role, limit, whs, supplierId] of userDefs) {
    U[role + (U[role] ? "2" : "")] = (await prisma.user.create({ data: { email, name, role, approvalLimit: limit, passwordHash: hash, supplierId, warehouses: { create: whs.map((warehouseId) => ({ warehouseId })) } } })).id;
  }
  const admin = (await loadAuthUser(U.ADMIN))!;
  const req = { user: admin, id: "seed" };

  // ------------------------------------------------------------------ purchase orders with receipt history (drives supplier analytics)
  type L = [string, number, number];
  let poSeq = 0;
  async function po(o: { sup: string; wh: string; daysAgo: number; leadDays: number; lines: L[]; status: string; receipts?: { lateDays: number; frac: number; rejectFrac?: number }[]; promised?: number }) {
    poSeq++;
    const orderDate = ago(o.daysAgo);
    const expected = new Date(orderDate.getTime() + o.leadDays * DAY);
    const total = o.lines.reduce((s, [, q, p]) => s + q * p, 0);
    const p = await prisma.purchaseOrder.create({
      data: {
        number: `PO-${String(100 + poSeq).padStart(6, "0")}`, supplierId: S[o.sup], warehouseId: o.wh, status: o.status as never, orderDate, expectedDate: expected, totalAmount: total,
        createdById: U.PROCUREMENT_OFFICER, approvedById: ["DRAFT", "PENDING_APPROVAL"].includes(o.status) ? null : U.FINANCE_OFFICER, approvedAt: ["DRAFT", "PENDING_APPROVAL"].includes(o.status) ? null : orderDate,
        sentAt: ["DRAFT", "PENDING_APPROVAL", "APPROVED"].includes(o.status) ? null : orderDate, promisedDate: o.promised !== undefined ? new Date(expected.getTime() + o.promised * DAY) : null, createdAt: orderDate,
        lines: { create: o.lines.map(([sku, q, price], i) => ({ lineNo: i + 1, itemId: I[sku].id, qtyOrdered: q, unitPrice: price })) },
      },
      include: { lines: true },
    });
    for (const [ri, r] of (o.receipts ?? []).entries()) {
      const at = new Date(expected.getTime() + r.lateDays * DAY);
      await tx(async (t) => {
        const grn = await t.goodsReceipt.create({ data: { number: `GRN-${String(500 + poSeq * 3 + ri).padStart(6, "0")}`, poId: p.id, warehouseId: o.wh, deliveryNote: `DN-${o.sup.slice(4)}-${poSeq}${ri}`, receivedById: U.WAREHOUSE_OPERATOR, receivedAt: at } });
        for (const [li, pl] of p.lines.entries()) {
          const qty = Math.round(Number(pl.qtyOrdered) * r.frac);
          const rej = Math.round(qty * (r.rejectFrac ?? 0));
          const lot = `${grn.number}-L${li + 1}`;
          await t.goodsReceiptLine.create({ data: { receiptId: grn.id, poLineId: pl.id, itemId: pl.itemId, qtyReceived: qty - rej, qtyRejected: rej, lotNumber: lot } });
          await t.purchaseOrderLine.update({ where: { id: pl.id }, data: { qtyReceived: { increment: qty - rej } } });
          if (qty - rej > 0) await receiveIntoLot(t, { itemId: pl.itemId, warehouseId: o.wh, qty: qty - rej, lotNumber: lot, sourceType: "GOODS_RECEIPT", sourceId: grn.id, supplierId: S[o.sup], ledgerType: "RECEIPT", refType: "GoodsReceipt", refId: grn.id, userId: U.WAREHOUSE_OPERATOR, at });
        }
      });
    }
    return p;
  }
  // Fully received history (on time / late / with rejects).
  await po({ sup: "SUP-ALUCO", wh: whP.id, daysAgo: 95, leadDays: 12, status: "CLOSED", lines: [["RM-ALU-TUBE", 400, 305], ["RM-STEEL-SHT", 500, 76]], receipts: [{ lateDays: -1, frac: 1 }] });
  await po({ sup: "SUP-ALUCO", wh: whP.id, daysAgo: 40, leadDays: 12, status: "RECEIVED", lines: [["RM-ALU-TUBE", 300, 310], ["RM-PAINT-PWD", 60, 540]], receipts: [{ lateDays: 0, frac: 1 }] });
  await po({ sup: "SUP-CELLX", wh: whP.id, daysAgo: 80, leadDays: 21, status: "RECEIVED", lines: [["RM-CELL-21700", 3000, 205], ["RM-BMS-36V", 60, 940]], receipts: [{ lateDays: 6, frac: 1, rejectFrac: 0.03 }] });
  await po({ sup: "SUP-CELLX", wh: whP.id, daysAgo: 35, leadDays: 21, status: "PARTIALLY_RECEIVED", lines: [["RM-CELL-21700", 2000, 210]], receipts: [{ lateDays: 4, frac: 0.5, rejectFrac: 0.02 }] });
  await po({ sup: "SUP-MOTO3", wh: whP.id, daysAgo: 70, leadDays: 18, status: "RECEIVED", lines: [["RM-MOTOR-250", 60, 5150]], receipts: [{ lateDays: 1, frac: 1 }] });
  await po({ sup: "SUP-WHEEL", wh: whP.id, daysAgo: 60, leadDays: 10, status: "RECEIVED", lines: [["RM-RIM-26", 160, 630], ["RM-TYRE-26", 160, 415]], receipts: [{ lateDays: 0, frac: 1, rejectFrac: 0.01 }] });
  await po({ sup: "SUP-FAST1", wh: whP.id, daysAgo: 50, leadDays: 5, status: "RECEIVED", lines: [["RM-BOLT-M6", 8000, 3.4], ["RM-HARNESS", 900, 47]], receipts: [{ lateDays: 3, frac: 1 }] });
  await po({ sup: "SUP-PACK2", wh: whP.id, daysAgo: 45, leadDays: 4, status: "RECEIVED", lines: [["RM-CARTON-L", 150, 158]], receipts: [{ lateDays: 9, frac: 1, rejectFrac: 0.08 }] });
  await po({ sup: "SUP-CAST7", wh: whC.id, daysAgo: 55, leadDays: 15, status: "RECEIVED", lines: [["RM-PUMP-HSG", 80, 1440], ["RM-IMPELLER", 80, 815], ["RM-SEAL-KIT", 100, 255]], receipts: [{ lateDays: 2, frac: 1 }] });
  await po({ sup: "SUP-CAST7", wh: whC.id, daysAgo: 52, leadDays: 10, status: "RECEIVED", lines: [["RM-CU-WIRE", 120, 975], ["RM-BOLT-M6", 1500, 3.5], ["RM-CARTON-L", 90, 160]], receipts: [{ lateDays: -2, frac: 1 }] });
  // Open pipeline: overdue (supplier delay), sent, acknowledged, awaiting approval, draft.
  await po({ sup: "SUP-MOTO3", wh: whP.id, daysAgo: 26, leadDays: 18, status: "ACKNOWLEDGED", promised: 5, lines: [["RM-MOTOR-250", 40, 5200]] });
  await po({ sup: "SUP-WHEEL", wh: whP.id, daysAgo: 4, leadDays: 10, status: "SENT", lines: [["RM-RIM-26", 100, 640], ["RM-TYRE-26", 100, 420]] });
  await po({ sup: "SUP-ALUCO", wh: whP.id, daysAgo: 2, leadDays: 12, status: "SENT", lines: [["RM-ALU-TUBE", 250, 312]] });
  await po({ sup: "SUP-CELLX", wh: whP.id, daysAgo: 1, leadDays: 21, status: "PENDING_APPROVAL", lines: [["RM-CELL-21700", 4000, 208], ["RM-BMS-36V", 100, 945]] });
  await po({ sup: "SUP-CAST7", wh: whC.id, daysAgo: 1, leadDays: 15, status: "PENDING_APPROVAL", lines: [["RM-PUMP-HSG", 40, 1450]] });
  await po({ sup: "SUP-ALUCO", wh: whP.id, daysAgo: 0, leadDays: 12, status: "DRAFT", lines: [["RM-STEEL-SHT", 300, 78]] });
  // Semi-finished opening stock (produced before go-live) for both warehouses.
  await tx(async (t) => {
    for (const [sku, wh, qty] of [["SF-FRAME-AL", whP.id, 12], ["SF-BATT-36V", whP.id, 14]] as const) {
      await receiveIntoLot(t, { itemId: I[sku].id, warehouseId: wh, qty, lotNumber: `OPEN-${sku}`, sourceType: "OPENING_BALANCE", sourceId: "go-live", ledgerType: "ADJUSTMENT", refType: "OpeningBalance", refId: "go-live", reason: "Opening balance at go-live", at: ago(100) });
    }
  });
  log("✓ master data, suppliers, users, purchase history");

  // ------------------------------------------------------------------ production through the real workflow engine
  const mkWo = async (sku: string, wh: string, wcId: string, qty: number, dueIn: number, priority = 3) => {
    const b = await prisma.bom.findFirstOrThrow({ where: { productItemId: I[sku].id, status: "ACTIVE" } });
    const n = (await prisma.$queryRaw<{ n: bigint }[]>`SELECT nextval('document_number_seq') AS n`)[0].n;
    return prisma.workOrder.create({ data: { number: `WO-${String(n).padStart(6, "0")}`, productItemId: I[sku].id, bomId: b.id, warehouseId: wh, workCenterId: wcId, qtyPlanned: qty, dueDate: ahead(dueIn), priority, createdById: U.PRODUCTION_PLANNER } });
  };
  const run = async (woId: string, steps: ("reserve" | "release" | "start")[]) => {
    for (const s of steps) {
      if (s === "reserve") await reserveMaterials(req, woId);
      if (s === "release") await simpleTransition(req, woId, "RELEASED");
      if (s === "start") await simpleTransition(req, woId, "IN_PROGRESS", { startedAt: new Date() });
    }
  };
  const inspect = async (batchId: string, result: "PASS" | "FAIL" | "HOLD" | "RELEASE", notes?: string, defects = 0) => {
    const batch = await prisma.productionBatch.findUniqueOrThrow({ where: { id: batchId } });
    const next = ({ PENDING_QC: { PASS: "PASSED", FAIL: "REJECTED", HOLD: "ON_HOLD" }, ON_HOLD: { PASS: "PASSED", FAIL: "REJECTED" }, PASSED: { RELEASE: "RELEASED", HOLD: "ON_HOLD" } } as Record<string, Record<string, string>>)[batch.status][result];
    await prisma.qualityInspection.create({ data: { batchId, inspectorId: U.QUALITY_INSPECTOR, result, sampleSize: 5, defects, notes } });
    await prisma.productionBatch.update({ where: { id: batchId }, data: { status: next as never } });
    await prisma.stockLot.updateMany({ where: { batchId }, data: { status: next === "RELEASED" ? "AVAILABLE" : next === "REJECTED" ? "REJECTED" : "QUARANTINE" } });
  };

  // Frames + batteries (semi-finished) — completed.
  const woFrame = await mkWo("SF-FRAME-AL", whP.id, wc.weld.id, 20, -2, 2);
  await run(woFrame.id, ["reserve", "release", "start"]);
  const fb1 = await recordOutput(req, woFrame.id, { qtyGood: 19, qtyScrap: 1 });
  await inspect(fb1.id, "PASS"); await inspect(fb1.id, "RELEASE");
  await simpleTransition(req, woFrame.id, "COMPLETED", { completedAt: new Date() });

  const woBatt = await mkWo("SF-BATT-36V", whP.id, wc.batt.id, 24, -1, 2);
  await run(woBatt.id, ["reserve", "release", "start"]);
  const bb1 = await recordOutput(req, woBatt.id, { qtyGood: 24, qtyScrap: 0 });
  await inspect(bb1.id, "PASS"); await inspect(bb1.id, "RELEASE");
  await simpleTransition(req, woBatt.id, "COMPLETED", { completedAt: new Date() });

  // City e-bikes: completed, 3 batches (released / on hold / rejected) → quality + dispatch demo.
  const woCity = await mkWo("FG-EBIKE-CITY", whP.id, wc.asm.id, 20, 1, 1);
  await run(woCity.id, ["reserve", "release", "start"]);
  const c1 = await recordOutput(req, woCity.id, { qtyGood: 10, qtyScrap: 0 });
  await inspect(c1.id, "PASS"); await inspect(c1.id, "RELEASE");
  const c2 = await recordOutput(req, woCity.id, { qtyGood: 6, qtyScrap: 1 });
  await inspect(c2.id, "HOLD", "Brake cable torque out of spec on 2/5 samples — awaiting rework check", 2);
  const c3 = await recordOutput(req, woCity.id, { qtyGood: 3, qtyScrap: 0 });
  await inspect(c3.id, "FAIL", "Battery connector polarity reversed — whole batch rejected", 5);
  await simpleTransition(req, woCity.id, "COMPLETED", { completedAt: new Date() });

  // Pumps in Chennai: completed and released.
  const woPump = await mkWo("FG-PUMP-1HP", whC.id, wc.pump.id, 40, 0, 2);
  await run(woPump.id, ["reserve", "release", "start"]);
  const p1 = await recordOutput(req, woPump.id, { qtyGood: 24, qtyScrap: 1 });
  await inspect(p1.id, "PASS"); await inspect(p1.id, "RELEASE");
  const p2 = await recordOutput(req, woPump.id, { qtyGood: 14, qtyScrap: 1 });
  await inspect(p2.id, "PASS");

  // Cargo bikes: in progress. More City bikes: released. Frames: reserved. Others: planned (one will be short).
  const woCargo = await mkWo("FG-EBIKE-CARGO", whP.id, wc.asm.id, 4, 5, 2);
  await run(woCargo.id, ["reserve", "release", "start"]);
  const cg1 = await recordOutput(req, woCargo.id, { qtyGood: 2, qtyScrap: 0 });
  await inspect(cg1.id, "PASS");
  const woCity2 = await mkWo("FG-EBIKE-CITY", whP.id, wc.asm.id, 6, 6, 3);
  await run(woCity2.id, ["reserve", "release"]);
  const woFrame2 = await mkWo("SF-FRAME-AL", whP.id, wc.weld.id, 30, 4, 2);
  await run(woFrame2.id, ["reserve"]);
  await mkWo("SF-BATT-36V", whP.id, wc.batt.id, 90, 8, 3); // needs ~3,620 cells vs ~2,900 free → shortage demo
  await mkWo("FG-EBIKE-CARGO", whP.id, wc.asm.id, 25, 12, 4);
  await mkWo("FG-PUMP-1HP", whC.id, wc.pump.id, 30, 10, 3);
  const woFail = await mkWo("FG-PUMP-1HP", whC.id, wc.pump.id, 10, -3, 2);
  await run(woFail.id, ["reserve", "release", "start"]);
  await recordOutput(req, woFail.id, { qtyGood: 4, qtyScrap: 1 });
  await simpleTransition(req, woFail.id, "FAILED", { failureReason: "Winding machine WC-PUMP tripped (motor overheating); remaining 5 units not produced" });
  log("✓ work orders, batches, quality inspections");

  // ------------------------------------------------------------------ dispatch
  const mkDispatch = async (customer: string, wh: string, lines: [string, number][], requestedIn: number, status: "DRAFT" | "ALLOCATED" | "SHIPPED" | "DELIVERED", createdDaysAgo = 3) => {
    const n = (await prisma.$queryRaw<{ n: bigint }[]>`SELECT nextval('document_number_seq') AS n`)[0].n;
    const batches = await prisma.productionBatch.findMany({ where: { id: { in: lines.map((l) => l[0]) } } });
    const d = await prisma.dispatchOrder.create({ data: { number: `DSP-${String(n).padStart(6, "0")}`, customerName: customer, shipToAddress: "Plot 12, MIDC Industrial Area, Synthetic City 411000", warehouseId: wh, requestedDate: ahead(requestedIn), createdById: U.WAREHOUSE_OPERATOR, createdAt: ago(createdDaysAgo), lines: { create: lines.map(([batchId, qty]) => ({ batchId, qty, itemId: batches.find((b) => b.id === batchId)!.itemId })) } } });
    if (status === "DRAFT") return d;
    await tx(async (t) => {
      for (const [batchId, qty] of lines) {
        const lot = await t.stockLot.findUniqueOrThrow({ where: { batchId } });
        await t.$executeRaw`UPDATE "StockBalance" SET reserved = reserved + ${qty} WHERE "itemId" = ${lot.itemId} AND "warehouseId" = ${lot.warehouseId}`;
        if (status !== "ALLOCATED") {
          await issueFromLot(t, { lotId: lot.id, qty, fromReserved: true, ledgerType: "DISPATCH", refType: "DispatchOrder", refId: d.id, userId: U.WAREHOUSE_OPERATOR });
        }
      }
      if (status === "ALLOCATED") return t.dispatchOrder.update({ where: { id: d.id }, data: { status } });
      const trk = `SBX${d.id.slice(-10).toUpperCase()}`;
      await t.shipment.create({ data: { dispatchId: d.id, carrier: "SANDBOX-EXPRESS", trackingNumber: trk, labelRef: `label://${trk}.pdf`, status: status === "DELIVERED" ? "DELIVERED" : "IN_TRANSIT", createdAt: ago(createdDaysAgo - 1) } });
      await t.dispatchOrder.update({ where: { id: d.id }, data: { status, carrier: "SANDBOX-EXPRESS", trackingNumber: trk, shippedAt: ago(createdDaysAgo - 1), deliveredAt: status === "DELIVERED" ? ago(Math.max(0, createdDaysAgo - 2)) : null } });
    });
    return d;
  };
  await mkDispatch("Urban Wheels Retail (synthetic)", whP.id, [[c1.id, 4]], -1, "DELIVERED", 4);
  await mkDispatch("GreenCommute Fleet (synthetic)", whP.id, [[c1.id, 3]], 2, "SHIPPED", 2);
  await mkDispatch("Krishi Agro Stores (synthetic)", whC.id, [[p1.id, 10]], 1, "SHIPPED", 3);
  await mkDispatch("Krishi Agro Stores (synthetic)", whC.id, [[p1.id, 6]], 4, "ALLOCATED", 1);
  await mkDispatch("Metro Bike Rentals (synthetic)", whP.id, [[c1.id, 2]], 5, "DRAFT", 0);
  log("✓ dispatch orders and shipments");

  // ------------------------------------------------------------------ demand history (12 months), downtime
  const months = Array.from({ length: 12 }, (_, i) => { const d = new Date(); d.setUTCDate(1); d.setUTCHours(0, 0, 0, 0); d.setUTCMonth(d.getUTCMonth() - (12 - i)); return d; });
  const base: Record<string, [number, number]> = { "FG-EBIKE-CITY": [30, 2.5], "FG-EBIKE-CARGO": [8, 0.6], "FG-PUMP-1HP": [45, 0.8], "RM-CELL-21700": [1600, 90], "RM-ALU-TUBE": [140, 6], "RM-BOLT-M6": [1800, 40], "RM-MOTOR-250": [36, 2], "RM-TYRE-26": [70, 4] };
  for (const [sku, [b, trend]] of Object.entries(base)) {
    await prisma.demandHistory.createMany({ data: months.map((m, i) => ({ itemId: I[sku].id, period: m, qty: Math.round(b + trend * i + (b * 0.12) * Math.sin(i * 1.7)) })) });
  }
  const dt: [keyof typeof wc, string, string, number, number][] = [
    ["asm", "BREAKDOWN", "Conveyor drive belt snapped", 26, 5], ["asm", "CHANGEOVER", "City → Cargo fixture change", 18, 2], ["asm", "MATERIAL_SHORTAGE", "Waiting for motors (PO delay)", 9, 7],
    ["weld", "BREAKDOWN", "Welding robot wire-feed fault", 21, 3], ["weld", "PLANNED_MAINTENANCE", "Quarterly torch service", 12, 4], ["batt", "QUALITY", "Cell IR tester recalibration", 15, 2.5],
    ["pump", "BREAKDOWN", "Winding machine motor overheating", 3, 9], ["pump", "CHANGEOVER", "Impeller die change", 11, 1.5], ["asm", "BREAKDOWN", "Torque tool controller failure", 4, 3],
  ];
  for (const [w, category, reason, daysAgo, hours] of dt) {
    const s = ago(daysAgo, 9);
    await prisma.downtimeEvent.create({ data: { workCenterId: wc[w].id, category, reason, startedAt: s, endedAt: new Date(s.getTime() + hours * 3600000) } });
  }
  log("✓ demand history and downtime events");
  return { users: U, items: I, warehouses: { pune: whP.id, chennai: whC.id }, suppliers: S };
}

if (require.main === module) {
  seed()
    .then(() => { console.log(`Seed complete. Demo password: ${DEMO_PASSWORD}`); return prisma.$disconnect(); })
    .catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
}

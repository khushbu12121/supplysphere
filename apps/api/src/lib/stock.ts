/**
 * Inventory engine — the only code allowed to change stock.
 *
 * Concurrency model (documented in docs/ARCHITECTURE.md §Concurrency):
 *  - StockBalance rows are changed only by *conditional* UPDATEs
 *    (`... WHERE "onHand" - "reserved" >= qty`). Postgres takes a row lock, re-evaluates
 *    the predicate after any concurrent commit, and updates 0 rows if stock is gone.
 *    That makes over-allocation impossible without application-level locks.
 *  - Lots are picked FIFO under `SELECT ... FOR UPDATE`.
 *  - CHECK constraints (onHand >= 0, reserved <= onHand) back everything up.
 *  - Every on-hand change writes an append-only StockLedger row inside the same transaction.
 */
import { Prisma, Tx, D, DecValue } from "./prisma";
import { conflict, notFound, unprocessable } from "./errors";
import type { LedgerType, LotStatus } from "../generated/prisma/enums";

type Num = DecValue;

interface Ref {
  refType: string;
  refId: string;
  userId?: string | null;
  reason?: string | null;
  /** Backdating is only used by the synthetic-data seed. */
  at?: Date;
}

export async function ensureBalance(t: Tx, itemId: string, warehouseId: string) {
  await t.$executeRaw`
    INSERT INTO "StockBalance"(id, "itemId", "warehouseId", "onHand", reserved, "updatedAt")
    VALUES (${"sb_" + itemId + "_" + warehouseId}, ${itemId}, ${warehouseId}, 0, 0, now())
    ON CONFLICT ("itemId", "warehouseId") DO NOTHING`;
}

async function bumpOnHand(t: Tx, itemId: string, warehouseId: string, delta: Num): Promise<Prisma.Decimal> {
  const rows = await t.$queryRaw<{ onHand: Prisma.Decimal }[]>`
    UPDATE "StockBalance" SET "onHand" = "onHand" + ${String(delta)}::numeric, "updatedAt" = now()
    WHERE "itemId" = ${itemId} AND "warehouseId" = ${warehouseId}
      AND "onHand" + ${String(delta)}::numeric >= "reserved"
    RETURNING "onHand"`;
  if (!rows.length) throw conflict("INSUFFICIENT_STOCK", "Not enough unreserved stock for this movement", { itemId, warehouseId, delta: String(delta) });
  return D(rows[0].onHand);
}

/** Put stock into a new lot (goods receipt, production output, positive adjustment). */
export async function receiveIntoLot(
  t: Tx,
  a: { itemId: string; warehouseId: string; qty: Num; lotNumber: string; status?: LotStatus; sourceType: string; sourceId: string; supplierId?: string; batchId?: string; ledgerType: LedgerType } & Ref,
) {
  const qty = D(a.qty);
  if (qty.lte(0)) throw unprocessable("INVALID_QUANTITY", "Quantity must be positive");
  await ensureBalance(t, a.itemId, a.warehouseId);
  const dup = await t.stockLot.findUnique({ where: { itemId_warehouseId_lotNumber: { itemId: a.itemId, warehouseId: a.warehouseId, lotNumber: a.lotNumber } } });
  if (dup) throw conflict("DUPLICATE_LOT", `Lot ${a.lotNumber} already exists for this item in this warehouse`);
  const lot = await t.stockLot.create({
    data: {
      itemId: a.itemId, warehouseId: a.warehouseId, lotNumber: a.lotNumber, qtyInitial: qty, qtyRemaining: qty,
      status: a.status ?? "AVAILABLE", sourceType: a.sourceType, sourceId: a.sourceId, supplierId: a.supplierId, batchId: a.batchId, receivedAt: a.at,
    },
  });
  const after = await bumpOnHand(t, a.itemId, a.warehouseId, qty);
  await t.stockLedger.create({
    data: { itemId: a.itemId, warehouseId: a.warehouseId, type: a.ledgerType, qty, balanceAfter: after, lotId: lot.id, refType: a.refType, refId: a.refId, userId: a.userId, reason: a.reason, createdAt: a.at },
  });
  return lot;
}

/** Atomically reserve stock. Returns false (no exception) if not enough is free. */
export async function tryReserve(t: Tx, itemId: string, warehouseId: string, qty: Num): Promise<boolean> {
  await ensureBalance(t, itemId, warehouseId);
  const n = await t.$executeRaw`
    UPDATE "StockBalance" SET reserved = reserved + ${String(qty)}::numeric, "updatedAt" = now()
    WHERE "itemId" = ${itemId} AND "warehouseId" = ${warehouseId}
      AND "onHand" - reserved >= ${String(qty)}::numeric`;
  return n === 1;
}

export async function unreserve(t: Tx, itemId: string, warehouseId: string, qty: Num) {
  if (D(qty).lte(0)) return;
  const n = await t.$executeRaw`
    UPDATE "StockBalance" SET reserved = reserved - ${String(qty)}::numeric, "updatedAt" = now()
    WHERE "itemId" = ${itemId} AND "warehouseId" = ${warehouseId} AND reserved >= ${String(qty)}::numeric`;
  if (n !== 1) throw conflict("STOCK_MISMATCH", "Reservation balance is lower than expected", { itemId, warehouseId });
}

export interface Pick {
  lotId: string;
  lotNumber: string;
  qty: Prisma.Decimal;
}

/**
 * Remove stock FIFO across AVAILABLE lots. `fromReserved` consumes a prior reservation
 * (production issue) instead of free stock.
 */
export async function issueFifo(
  t: Tx,
  a: { itemId: string; warehouseId: string; qty: Num; fromReserved: boolean; ledgerType: LedgerType } & Ref,
): Promise<Pick[]> {
  const qty = D(a.qty);
  if (qty.lte(0)) throw unprocessable("INVALID_QUANTITY", "Quantity must be positive");
  const q = String(qty);
  const rows = a.fromReserved
    ? await t.$queryRaw<{ onHand: Prisma.Decimal }[]>`
        UPDATE "StockBalance" SET "onHand" = "onHand" - ${q}::numeric, reserved = reserved - ${q}::numeric, "updatedAt" = now()
        WHERE "itemId" = ${a.itemId} AND "warehouseId" = ${a.warehouseId} AND reserved >= ${q}::numeric AND "onHand" >= ${q}::numeric
        RETURNING "onHand"`
    : await t.$queryRaw<{ onHand: Prisma.Decimal }[]>`
        UPDATE "StockBalance" SET "onHand" = "onHand" - ${q}::numeric, "updatedAt" = now()
        WHERE "itemId" = ${a.itemId} AND "warehouseId" = ${a.warehouseId} AND "onHand" - reserved >= ${q}::numeric
        RETURNING "onHand"`;
  if (!rows.length) {
    throw conflict("INSUFFICIENT_STOCK", a.fromReserved ? "Reserved quantity is insufficient for this issue" : "Not enough free stock", { itemId: a.itemId, qty: q });
  }
  const finalOnHand = D(rows[0].onHand);
  const lots = await t.$queryRaw<{ id: string; lotNumber: string; qtyRemaining: Prisma.Decimal }[]>`
    SELECT id, "lotNumber", "qtyRemaining" FROM "StockLot"
    WHERE "itemId" = ${a.itemId} AND "warehouseId" = ${a.warehouseId} AND status = 'AVAILABLE' AND "qtyRemaining" > 0
    ORDER BY "receivedAt", id FOR UPDATE`;
  let remaining = qty;
  let running = finalOnHand.add(qty);
  const picks: Pick[] = [];
  for (const lot of lots) {
    if (remaining.lte(0)) break;
    const take = Prisma.Decimal.min(remaining, D(lot.qtyRemaining));
    await t.$executeRaw`UPDATE "StockLot" SET "qtyRemaining" = "qtyRemaining" - ${String(take)}::numeric WHERE id = ${lot.id}`;
    running = running.sub(take);
    await t.stockLedger.create({
      data: { itemId: a.itemId, warehouseId: a.warehouseId, type: a.ledgerType, qty: take.neg(), balanceAfter: running, lotId: lot.id, refType: a.refType, refId: a.refId, userId: a.userId, reason: a.reason, createdAt: a.at },
    });
    picks.push({ lotId: lot.id, lotNumber: lot.lotNumber, qty: take });
    remaining = remaining.sub(take);
  }
  if (remaining.gt(0)) {
    // Balance said stock exists but lots disagree → ledger/lot drift. Roll back everything.
    throw conflict("STOCK_MISMATCH", "Lot quantities do not support the stock balance; run inventory reconciliation", { itemId: a.itemId, warehouseId: a.warehouseId, missing: String(remaining) });
  }
  return picks;
}

/** Issue from one specific lot (dispatch of a released batch, scrap of a rejected batch). */
export async function issueFromLot(t: Tx, a: { lotId: string; qty: Num; fromReserved: boolean; ledgerType: LedgerType; allowStatus?: LotStatus[] } & Ref) {
  const qty = D(a.qty);
  const [lot] = await t.$queryRaw<{ id: string; itemId: string; warehouseId: string; qtyRemaining: Prisma.Decimal; status: LotStatus }[]>`
    SELECT id, "itemId", "warehouseId", "qtyRemaining", status FROM "StockLot" WHERE id = ${a.lotId} FOR UPDATE`;
  if (!lot) throw notFound("Lot");
  if (!(a.allowStatus ?? ["AVAILABLE"]).includes(lot.status)) throw conflict("LOT_NOT_AVAILABLE", `Lot is ${lot.status}`);
  if (D(lot.qtyRemaining).lt(qty)) throw conflict("INSUFFICIENT_STOCK", "Lot does not hold enough quantity");
  const q = String(qty);
  const rows = a.fromReserved
    ? await t.$queryRaw<{ onHand: Prisma.Decimal }[]>`
        UPDATE "StockBalance" SET "onHand" = "onHand" - ${q}::numeric, reserved = reserved - ${q}::numeric, "updatedAt" = now()
        WHERE "itemId" = ${lot.itemId} AND "warehouseId" = ${lot.warehouseId} AND reserved >= ${q}::numeric AND "onHand" >= ${q}::numeric RETURNING "onHand"`
    : await t.$queryRaw<{ onHand: Prisma.Decimal }[]>`
        UPDATE "StockBalance" SET "onHand" = "onHand" - ${q}::numeric, "updatedAt" = now()
        WHERE "itemId" = ${lot.itemId} AND "warehouseId" = ${lot.warehouseId} AND "onHand" - reserved >= ${q}::numeric RETURNING "onHand"`;
  if (!rows.length) throw conflict("INSUFFICIENT_STOCK", "Stock balance does not allow this movement");
  await t.$executeRaw`UPDATE "StockLot" SET "qtyRemaining" = "qtyRemaining" - ${q}::numeric WHERE id = ${lot.id}`;
  await t.stockLedger.create({
    data: { itemId: lot.itemId, warehouseId: lot.warehouseId, type: a.ledgerType, qty: qty.neg(), balanceAfter: rows[0].onHand, lotId: lot.id, refType: a.refType, refId: a.refId, userId: a.userId, reason: a.reason, createdAt: a.at },
  });
  return lot;
}

/** Reconciliation: balance.onHand must equal Σ ledger and Σ lot remaining. */
export async function reconcile(t: Tx | { $queryRaw: Tx["$queryRaw"] }, itemId?: string) {
  const rows = await t.$queryRaw<
    { itemId: string; sku: string; warehouseId: string; warehouse: string; onHand: Prisma.Decimal; reserved: Prisma.Decimal; ledgerSum: Prisma.Decimal; lotSum: Prisma.Decimal }[]
  >`
    SELECT b."itemId", i.sku, b."warehouseId", w.code AS warehouse, b."onHand", b.reserved,
      COALESCE((SELECT SUM(l.qty) FROM "StockLedger" l WHERE l."itemId" = b."itemId" AND l."warehouseId" = b."warehouseId"), 0) AS "ledgerSum",
      COALESCE((SELECT SUM(s."qtyRemaining") FROM "StockLot" s WHERE s."itemId" = b."itemId" AND s."warehouseId" = b."warehouseId"), 0) AS "lotSum"
    FROM "StockBalance" b JOIN "Item" i ON i.id = b."itemId" JOIN "Warehouse" w ON w.id = b."warehouseId"
    WHERE (${itemId ?? null}::text IS NULL OR b."itemId" = ${itemId ?? null})
    ORDER BY i.sku`;
  return rows.map((r) => {
    const onHand = D(r.onHand), ledger = D(r.ledgerSum), lots = D(r.lotSum);
    return {
      itemId: r.itemId, sku: r.sku, warehouseId: r.warehouseId, warehouse: r.warehouse,
      onHand: Number(onHand), reserved: Number(r.reserved), ledgerSum: Number(ledger), lotSum: Number(lots),
      ledgerDrift: Number(onHand.sub(ledger)), lotDrift: Number(onHand.sub(lots)),
      ok: onHand.eq(ledger) && onHand.eq(lots),
    };
  });
}

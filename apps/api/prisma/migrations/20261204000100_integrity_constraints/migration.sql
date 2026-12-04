-- Domain integrity rules that Prisma's schema language cannot express.
-- These are the last line of defence: the service layer validates first,
-- but the database refuses any write that would corrupt stock.

-- Stock can never go negative and reservations can never exceed what is on hand.
ALTER TABLE "StockBalance" ADD CONSTRAINT "StockBalance_onHand_nonneg" CHECK ("onHand" >= 0);
ALTER TABLE "StockBalance" ADD CONSTRAINT "StockBalance_reserved_nonneg" CHECK ("reserved" >= 0);
ALTER TABLE "StockBalance" ADD CONSTRAINT "StockBalance_reserved_le_onhand" CHECK ("reserved" <= "onHand");

ALTER TABLE "StockLot" ADD CONSTRAINT "StockLot_qty_valid" CHECK ("qtyRemaining" >= 0 AND "qtyRemaining" <= "qtyInitial");

ALTER TABLE "PurchaseOrderLine" ADD CONSTRAINT "POLine_qty_positive" CHECK ("qtyOrdered" > 0 AND "unitPrice" >= 0 AND "qtyReceived" >= 0);
ALTER TABLE "GoodsReceiptLine" ADD CONSTRAINT "GRLine_qty_valid" CHECK ("qtyReceived" >= 0 AND "qtyRejected" >= 0);

ALTER TABLE "BomLine" ADD CONSTRAINT "BomLine_qty_positive" CHECK ("qty" > 0 AND "scrapPct" >= 0 AND "scrapPct" < 100);
ALTER TABLE "Bom" ADD CONSTRAINT "Bom_output_positive" CHECK ("outputQty" > 0);

ALTER TABLE "WorkOrder" ADD CONSTRAINT "WorkOrder_qty_valid" CHECK ("qtyPlanned" > 0 AND "qtyProduced" >= 0 AND "qtyScrapped" >= 0);

ALTER TABLE "MaterialReservation" ADD CONSTRAINT "Reservation_qty_valid"
  CHECK ("qtyReserved" >= 0 AND "qtyConsumed" >= 0 AND "qtyConsumed" <= "qtyReserved");

ALTER TABLE "ProductionBatch" ADD CONSTRAINT "Batch_qty_valid" CHECK ("qtyProduced" > 0 AND "qtyScrapped" >= 0);
ALTER TABLE "DispatchLine" ADD CONSTRAINT "DispatchLine_qty_positive" CHECK ("qty" > 0);

-- Only one ACTIVE BOM version per product.
CREATE UNIQUE INDEX "Bom_one_active_per_product" ON "Bom"("productItemId") WHERE "status" = 'ACTIVE';

-- The stock ledger and audit log are append-only. Corrections are new rows, never edits.
CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "StockLedger_append_only" BEFORE UPDATE OR DELETE ON "StockLedger"
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER "AuditLog_append_only" BEFORE UPDATE OR DELETE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Fast lookup for FIFO lot picking of available stock.
CREATE INDEX "StockLot_fifo_available" ON "StockLot"("itemId", "warehouseId", "receivedAt") WHERE "status" = 'AVAILABLE' AND "qtyRemaining" > 0;

-- Gap-free-enough, concurrency-safe document numbering (PO-, GRN-, WO-, BATCH-, DSP-).
CREATE SEQUENCE "document_number_seq" START 1000;

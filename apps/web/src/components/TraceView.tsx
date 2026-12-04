"use client";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { date, qty } from "@/lib/format";
import { ErrorState, KeyValue, Spinner, StatusBadge } from "./ui";

interface Trace {
  batch: { batchNumber: string; status: string; qtyProduced: number; qtyScrapped: number; producedAt: string; item: { sku: string; name: string }; workOrder: { number: string; bom: { version: number } }; inspections: { result: string; notes: string | null; createdAt: string }[] };
  materials: { item: { sku: string; unitCode: string }; lotNumber: string; qty: number; lotSource: string; goodsReceipt: string | null; purchaseOrder: string | null; supplier: { code: string; name: string } | null; receivedAt: string }[];
  dispatches: { number: string; customer: string; qty: number; status: string }[];
}

/** Batch genealogy: supplier → PO → receipt → lot → batch → customer. */
export function TraceView({ batchId }: { batchId: string }) {
  const q = useQuery({ queryKey: ["/batches", batchId, "trace"], queryFn: () => api.get<Trace>(`/batches/${batchId}/trace`) });
  if (q.isLoading) return <Spinner />;
  if (q.error) return <ErrorState error={q.error} />;
  const t = q.data!;
  return (
    <div className="space-y-4">
      <div className="rounded border border-surface-line">
        <KeyValue items={[["Batch", t.batch.batchNumber], ["Product", t.batch.item.sku], ["Work order", `${t.batch.workOrder.number} (BOM v${t.batch.workOrder.bom.version})`], ["Quality", <StatusBadge key="s" status={t.batch.status} />], ["Good / scrap", `${qty(t.batch.qtyProduced)} / ${qty(t.batch.qtyScrapped)}`], ["Produced", date(t.batch.producedAt)]]} />
      </div>
      <div>
        <h3 className="mb-1.5 text-[15px] font-semibold">Materials consumed</h3>
        <div className="overflow-x-auto rounded border border-surface-line">
          <table className="w-full text-[13px]">
            <thead><tr><th className="th">Material</th><th className="th">Lot</th><th className="th text-right">Qty</th><th className="th">Receipt</th><th className="th">PO</th><th className="th">Supplier</th></tr></thead>
            <tbody>
              {t.materials.map((m, i) => (
                <tr key={i}><td className="td font-medium">{m.item.sku}</td><td className="td">{m.lotNumber}</td><td className="td num text-right">{qty(m.qty, m.item.unitCode)}</td><td className="td">{m.goodsReceipt ?? <span className="text-ink-faint">{m.lotSource === "PRODUCTION_BATCH" ? "in-house batch" : "opening stock"}</span>}</td><td className="td">{m.purchaseOrder ?? "—"}</td><td className="td">{m.supplier?.name ?? "—"}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {!!t.batch.inspections.length && (
        <div>
          <h3 className="mb-1.5 text-[15px] font-semibold">Inspections</h3>
          <ul className="space-y-1 text-[13px]">{t.batch.inspections.map((i, k) => <li key={k} className="flex gap-2"><StatusBadge status={i.result} /><span className="text-ink-soft">{date(i.createdAt)}</span>{i.notes && <span>{i.notes}</span>}</li>)}</ul>
        </div>
      )}
      <div>
        <h3 className="mb-1.5 text-[15px] font-semibold">Shipped to</h3>
        {t.dispatches.length ? <ul className="space-y-1 text-[13px]">{t.dispatches.map((d) => <li key={d.number} className="flex gap-2"><span className="font-medium">{d.number}</span><span>{d.customer}</span><span className="num">{qty(d.qty)}</span><StatusBadge status={d.status} /></li>)}</ul> : <p className="text-[13px] text-ink-soft">Not dispatched.</p>}
      </div>
    </div>
  );
}

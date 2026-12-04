"use client";
import { useQuery } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { z } from "zod";
import { Field } from "@/components/ui";
import { api } from "@/lib/api";
import { isoDay, money } from "@/lib/format";
import { useAction } from "@/lib/hooks";

interface Opt { id: string; code?: string; sku?: string; name: string; status?: string; unitCode?: string; standardCost?: number; type?: string }

export const poSchema = z.object({
  supplierId: z.string().min(1, "Choose a supplier"),
  warehouseId: z.string().min(1, "Choose the receiving warehouse"),
  expectedDate: z.string().refine((d) => new Date(d) >= new Date(isoDay(new Date())), "Expected date can't be in the past"),
  lines: z.array(z.object({ itemId: z.string().min(1, "Choose an item"), qtyOrdered: z.coerce.number().positive("Quantity must be above 0"), unitPrice: z.coerce.number().min(0, "Price can't be negative") })).min(1, "Add at least one line"),
}).refine((v) => new Set(v.lines.map((l) => l.itemId)).size === v.lines.length, { message: "Each item can appear only once", path: ["lines"] });

export function PoForm({ onDone }: { onDone: () => void }) {
  const router = useRouter();
  const suppliers = useQuery({ queryKey: ["/suppliers", "all"], queryFn: () => api.page<Opt>("/suppliers?pageSize=200&status=ACTIVE") });
  const warehouses = useQuery({ queryKey: ["/master/warehouses"], queryFn: () => api.get<Opt[]>("/master/warehouses") });
  const items = useQuery({ queryKey: ["/master/items", "purchasable"], queryFn: () => api.page<Opt>("/master/items?pageSize=200&sort=sku&order=asc") });
  const purchasable = (items.data?.data ?? []).filter((i) => i.type !== "FINISHED");
  const [v, setV] = useState({ supplierId: "", warehouseId: "", expectedDate: isoDay(new Date(Date.now() + 10 * 86400000)), notes: "", lines: [{ itemId: "", qtyOrdered: "", unitPrice: "" }] });
  const [err, setErr] = useState<Record<string, string>>({});
  const create = useAction((b: object) => api.post<{ id: string; number: string }>("/purchase-orders", b), {
    success: (r) => `Draft ${r.number} created`,
    invalidate: ["/purchase-orders", "/dashboard"],
    onSuccess: (r) => { onDone(); router.push(`/purchase-orders/${r.id}`); },
  });
  const total = v.lines.reduce((s, l) => s + Number(l.qtyOrdered || 0) * Number(l.unitPrice || 0), 0);
  const setLine = (i: number, k: string, val: string) => {
    const lines = v.lines.map((l, j) => (j === i ? { ...l, [k]: val } : l));
    if (k === "itemId" && !lines[i].unitPrice) lines[i].unitPrice = String(purchasable.find((p) => p.id === val)?.standardCost ?? "");
    setV({ ...v, lines });
  };

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const p = poSchema.safeParse(v);
        if (!p.success) {
          const out: Record<string, string> = {};
          for (const i of p.error.issues) out[i.path.join(".")] ??= i.message;
          return setErr(out);
        }
        setErr({});
        create.mutate({ ...p.data, expectedDate: new Date(p.data.expectedDate).toISOString(), notes: v.notes || undefined });
      }}
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Supplier" error={err.supplierId}>
          <select className="input" value={v.supplierId} onChange={(e) => setV({ ...v, supplierId: e.target.value })}>
            <option value="">Select…</option>
            {suppliers.data?.data.map((s) => <option key={s.id} value={s.id}>{s.code} — {s.name}</option>)}
          </select>
        </Field>
        <Field label="Deliver to" error={err.warehouseId}>
          <select className="input" value={v.warehouseId} onChange={(e) => setV({ ...v, warehouseId: e.target.value })}>
            <option value="">Select…</option>
            {warehouses.data?.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
          </select>
        </Field>
        <Field label="Expected delivery" error={err.expectedDate}>
          <input className="input" type="date" value={v.expectedDate} onChange={(e) => setV({ ...v, expectedDate: e.target.value })} />
        </Field>
      </div>
      <div className="mt-4">
        <div className="label">Lines</div>
        <div className="space-y-2">
          {v.lines.map((l, i) => (
            <div key={i} className="grid grid-cols-[1fr_90px_110px_32px] gap-2">
              <div>
                <select aria-label={`Item for line ${i + 1}`} className="input" value={l.itemId} onChange={(e) => setLine(i, "itemId", e.target.value)}>
                  <option value="">Item…</option>
                  {purchasable.map((p) => <option key={p.id} value={p.id}>{p.sku} — {p.name} ({p.unitCode})</option>)}
                </select>
                {err[`lines.${i}.itemId`] && <span className="text-[12px] text-bad-600">{err[`lines.${i}.itemId`]}</span>}
              </div>
              <div>
                <input aria-label={`Quantity for line ${i + 1}`} className="input num" placeholder="Qty" inputMode="decimal" value={l.qtyOrdered} onChange={(e) => setLine(i, "qtyOrdered", e.target.value)} />
                {err[`lines.${i}.qtyOrdered`] && <span className="text-[12px] text-bad-600">{err[`lines.${i}.qtyOrdered`]}</span>}
              </div>
              <input aria-label={`Unit price for line ${i + 1}`} className="input num" placeholder="Unit price" inputMode="decimal" value={l.unitPrice} onChange={(e) => setLine(i, "unitPrice", e.target.value)} />
              <button type="button" className="btn-ghost btn-sm h-9" aria-label={`Remove line ${i + 1}`} disabled={v.lines.length === 1} onClick={() => setV({ ...v, lines: v.lines.filter((_, j) => j !== i) })}>
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
        </div>
        {err.lines && <p className="mt-1 text-[12px] text-bad-600">{err.lines}</p>}
        <button type="button" className="btn-ghost btn-sm mt-2" onClick={() => setV({ ...v, lines: [...v.lines, { itemId: "", qtyOrdered: "", unitPrice: "" }] })}>
          <Plus className="h-4 w-4" /> Add line
        </button>
      </div>
      <Field label="Notes for the supplier (optional)">
        <input className="input" value={v.notes} maxLength={500} onChange={(e) => setV({ ...v, notes: e.target.value })} />
      </Field>
      <div className="mt-4 flex items-center justify-between border-t border-surface-line pt-3">
        <span className="text-ink-soft">Order total <strong className="num ml-1 text-ink">{money(total)}</strong></span>
        <button className="btn-primary" disabled={create.isPending}>{create.isPending ? "Saving…" : "Save as draft"}</button>
      </div>
    </form>
  );
}

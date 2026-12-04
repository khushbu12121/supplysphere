"use client";
import { useQuery } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { Modal } from "@/components/overlay";
import { EmptyState, ErrorState, Field, PageHeader, Section, Spinner, StatusBadge } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { qty } from "@/lib/format";
import { useAction } from "@/lib/hooks";

interface Item { id: string; sku: string; name: string; type: string; unitCode: string }
interface Bom { id: string; version: number; status: string; outputQty: number; notes: string | null; product: Item; lines: { id: string; qty: number; unitCode: string; scrapPct: number; component: Item }[] }
interface Explosion { lines: { sku: string; name: string; unitCode: string; bomQty: number; bomUnit: string; scrapPct: number; required: number }[] }

export default function BomsPage() {
  const { can } = useAuth();
  const q = useQuery({ queryKey: ["/boms"], queryFn: () => api.get<Bom[]>("/boms") });
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  if (q.isLoading) return <Spinner />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  const boms = q.data!;
  const products = [...new Map(boms.map((b) => [b.product.id, b.product])).values()];
  const current = boms.find((b) => b.id === selected) ?? boms.find((b) => b.status === "ACTIVE");

  return (
    <>
      <PageHeader title="Bills of material" description="Versioned recipes. Exactly one version per product is active; work orders lock the version they were planned with." actions={can("bom:write") && <button className="btn-primary" onClick={() => setCreating(true)}>New BOM version</button>} />
      <div className="grid gap-4 lg:grid-cols-[300px_1fr]">
        <nav aria-label="Products" className="panel h-fit overflow-hidden">
          {products.map((p) => (
            <div key={p.id} className="border-b border-surface-line last:border-0">
              <div className="px-3 pt-2.5 text-[13.5px] font-medium">{p.sku}<span className="ml-1 font-normal text-ink-faint">{p.name}</span></div>
              <ul className="px-2 pb-2 pt-1">
                {boms.filter((b) => b.product.id === p.id).map((b) => (
                  <li key={b.id}>
                    <button onClick={() => setSelected(b.id)} aria-current={current?.id === b.id} className={`flex w-full items-center justify-between rounded px-2 py-1 text-left text-[13px] ${current?.id === b.id ? "bg-amber-50 ring-1 ring-amber-500/40" : "hover:bg-surface-sunken"}`}>
                      <span>Version {b.version}</span>
                      <StatusBadge status={b.status} />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
        {current ? <BomDetail bom={current} canWrite={can("bom:write")} /> : <EmptyState title="No BOMs yet" />}
      </div>
      <Modal open={creating} onClose={() => setCreating(false)} title="New BOM version" wide>
        <BomForm onDone={() => setCreating(false)} />
      </Modal>
    </>
  );
}

function BomDetail({ bom, canWrite }: { bom: Bom; canWrite: boolean }) {
  const [qtyIn, setQty] = useState("10");
  const ex = useQuery({ queryKey: ["/boms", bom.id, "explode", qtyIn], queryFn: () => api.get<Explosion>(`/boms/${bom.id}/explode?qty=${Number(qtyIn) || 1}`), enabled: Number(qtyIn) > 0 });
  const activate = useAction(() => api.post(`/boms/${bom.id}/activate`), { success: `Version ${bom.version} is now active`, invalidate: ["/boms"] });
  return (
    <div className="grid gap-4">
      <Section title={`${bom.product.sku} · version ${bom.version}`} actions={canWrite && bom.status === "DRAFT" && <button className="btn-primary btn-sm" onClick={() => activate.mutate(undefined)} disabled={activate.isPending}>Activate version</button>}>
        <table className="w-full text-[13.5px]">
          <thead><tr><th className="th">Component</th><th className="th text-right">Per {qty(bom.outputQty)} {bom.product.unitCode}</th><th className="th text-right">Scrap</th><th className="th">Stock unit</th></tr></thead>
          <tbody>
            {bom.lines.map((l) => (
              <tr key={l.id}>
                <td className="td"><div className="font-medium">{l.component.sku}</div><div className="text-[12px] text-ink-faint">{l.component.name}</div></td>
                <td className="td num text-right">{qty(l.qty, l.unitCode)}</td>
                <td className="td num text-right">{l.scrapPct ? `${l.scrapPct}%` : "—"}</td>
                <td className="td">{l.component.unitCode}{l.unitCode !== l.component.unitCode && <span className="ml-1 text-[12px] text-info-600">converted</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {bom.notes && <p className="px-4 py-2 text-[12.5px] text-ink-soft">{bom.notes}</p>}
      </Section>
      <Section title="Requirement calculator" actions={<label className="flex items-center gap-2 text-[13px] text-ink-soft">Build <input aria-label="Quantity to build" className="input num h-8 w-20" value={qtyIn} onChange={(e) => setQty(e.target.value)} inputMode="numeric" /> {bom.product.unitCode}</label>}>
        {ex.data && (
          <table className="w-full text-[13.5px]">
            <thead><tr><th className="th">Component</th><th className="th text-right">Gross need (incl. scrap)</th></tr></thead>
            <tbody>{ex.data.lines.map((l) => <tr key={l.sku}><td className="td font-medium">{l.sku}</td><td className="td num text-right">{qty(l.required, l.unitCode)}</td></tr>)}</tbody>
          </table>
        )}
      </Section>
    </div>
  );
}

function BomForm({ onDone }: { onDone: () => void }) {
  const items = useQuery({ queryKey: ["/master/items", "all"], queryFn: () => api.page<Item & { standardCost: number }>("/master/items?pageSize=200&sort=sku&order=asc") });
  const all = items.data?.data ?? [];
  const [productItemId, setProduct] = useState("");
  const [lines, setLines] = useState([{ componentItemId: "", qty: "", unitCode: "", scrapPct: "0" }]);
  const [issues, setIssues] = useState<{ code: string; message: string }[]>([]);
  const create = useAction((b: object) => api.post("/boms", b), {
    success: "Draft BOM version saved — activate it when ready",
    invalidate: ["/boms"],
    onSuccess: onDone,
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        setIssues([]);
        create.mutate(
          { productItemId, lines: lines.filter((l) => l.componentItemId).map((l) => ({ componentItemId: l.componentItemId, qty: Number(l.qty), unitCode: l.unitCode, scrapPct: Number(l.scrapPct || 0) })) },
          { onError: (err) => err instanceof ApiError && Array.isArray(err.body.details) && setIssues(err.body.details as { code: string; message: string }[]) },
        );
      }}
      className="space-y-3"
    >
      <Field label="Product">
        <select className="input" value={productItemId} onChange={(e) => setProduct(e.target.value)} required>
          <option value="">Select a finished or semi-finished item…</option>
          {all.filter((i) => i.type !== "RAW").map((i) => <option key={i.id} value={i.id}>{i.sku} — {i.name}</option>)}
        </select>
      </Field>
      <div className="label">Components per 1 unit</div>
      {lines.map((l, i) => (
        <div key={i} className="grid grid-cols-[1fr_80px_80px_70px_32px] gap-2">
          <select aria-label={`Component ${i + 1}`} className="input" value={l.componentItemId} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, componentItemId: e.target.value, unitCode: x.unitCode || all.find((a) => a.id === e.target.value)?.unitCode || "" } : x)))}>
            <option value="">Component…</option>
            {all.filter((a) => a.type !== "FINISHED").map((a) => <option key={a.id} value={a.id}>{a.sku}</option>)}
          </select>
          <input aria-label={`Qty ${i + 1}`} className="input num" placeholder="Qty" value={l.qty} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))} />
          <select aria-label={`Unit ${i + 1}`} className="input" value={l.unitCode} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, unitCode: e.target.value } : x)))}>
            {["", "EA", "KG", "G", "M", "CM", "L", "ML"].map((u) => <option key={u} value={u}>{u || "Unit"}</option>)}
          </select>
          <input aria-label={`Scrap % ${i + 1}`} className="input num" placeholder="Scrap %" value={l.scrapPct} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, scrapPct: e.target.value } : x)))} />
          <button type="button" className="btn-ghost btn-sm h-9" aria-label="Remove component" onClick={() => setLines(lines.filter((_, j) => j !== i))} disabled={lines.length === 1}><Trash2 className="h-4 w-4" /></button>
        </div>
      ))}
      <button type="button" className="btn-ghost btn-sm" onClick={() => setLines([...lines, { componentItemId: "", qty: "", unitCode: "", scrapPct: "0" }])}><Plus className="h-4 w-4" /> Add component</button>
      {!!issues.length && (
        <ul role="alert" className="rounded border border-bad-600/30 bg-bad-50 px-3 py-2 text-[13px] text-bad-700">
          {issues.map((i, k) => <li key={k}>{i.message}</li>)}
        </ul>
      )}
      <div className="flex justify-end"><button className="btn-primary" disabled={create.isPending || !productItemId}>Save draft version</button></div>
    </form>
  );
}

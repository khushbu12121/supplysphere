"use client";
import { useQuery } from "@tanstack/react-query";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { DataTable } from "@/components/DataTable";
import { Modal } from "@/components/overlay";
import { Field, PageHeader, StatusBadge } from "@/components/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { date, isoDay, qty } from "@/lib/format";
import { useAction, useList } from "@/lib/hooks";

interface Wo { id: string; number: string; status: string; qtyPlanned: number; qtyProduced: number; qtyScrapped: number; priority: number; dueDate: string; bom: { version: number; product: { sku: string; name: string; unitCode: string } }; workCenter: { code: string } | null; _count: { batches: number } }

const FILTERS: [string, string][] = [["PLANNED,MATERIALS_RESERVED,RELEASED,IN_PROGRESS", "Open"], ["PLANNED", "Planned"], ["IN_PROGRESS", "In progress"], ["COMPLETED,CLOSED", "Completed"], ["FAILED", "Failed"], ["", "All"]];

function WorkOrders() {
  const { can } = useAuth();
  const router = useRouter();
  const sp = useSearchParams();
  const [status, setStatus] = useState(sp.get("status") ?? FILTERS[0][0]);
  const [creating, setCreating] = useState(false);
  const list = useList<Wo>("/work-orders", { status }, { sort: "dueDate", order: "asc" });
  return (
    <>
      <PageHeader title="Work orders" description="Material is reserved all-or-nothing when a work order is reserved; competing orders can never take the same stock." actions={can("wo:plan") && <button className="btn-primary" onClick={() => setCreating(true)}>Plan work order</button>} />
      <DataTable
        {...list.tableProps}
        rowKey={(r) => r.id}
        onRowClick={(r) => router.push(`/work-orders/${r.id}`)}
        toolbar={<div className="flex flex-wrap gap-1" role="group" aria-label="Filter by status">{FILTERS.map(([v, l]) => <button key={l} aria-pressed={status === v} className={status === v ? "btn-secondary btn-sm border-graphite-500" : "btn-ghost btn-sm"} onClick={() => { setStatus(v); list.setPage(1); }}>{l}</button>)}</div>}
        empty={{ title: "No work orders in this view", hint: "Plan a work order from an active BOM to start production." }}
        columns={[
          { key: "number", header: "Work order", sortable: true, render: (r) => <span className="font-medium">{r.number}</span> },
          { key: "product", header: "Product", render: (r) => <><div>{r.bom.product.sku}</div><div className="text-[12px] text-ink-faint">BOM v{r.bom.version}</div></> },
          { key: "status", header: "Status", sortable: true, render: (r) => <StatusBadge status={r.status} /> },
          { key: "wc", header: "Work center", render: (r) => r.workCenter?.code ?? "—" },
          { key: "progress", header: "Produced / planned", align: "right", render: (r) => `${qty(r.qtyProduced)} / ${qty(r.qtyPlanned, r.bom.product.unitCode)}` },
          { key: "priority", header: "Priority", align: "right", sortable: true, render: (r) => `P${r.priority}` },
          { key: "dueDate", header: "Due", sortable: true, render: (r) => <span className={new Date(r.dueDate) < new Date() && !["COMPLETED", "CLOSED", "CANCELLED"].includes(r.status) ? "font-medium text-bad-600" : ""}>{date(r.dueDate)}</span> },
        ]}
      />
      <Modal open={creating} onClose={() => setCreating(false)} title="Plan work order">
        <WoForm onDone={(id) => { setCreating(false); router.push(`/work-orders/${id}`); }} />
      </Modal>
    </>
  );
}

function WoForm({ onDone }: { onDone: (id: string) => void }) {
  const items = useQuery({ queryKey: ["/master/items", "makeable"], queryFn: () => api.page<{ id: string; sku: string; name: string; type: string }>("/master/items?pageSize=200&sort=sku&order=asc") });
  const whs = useQuery({ queryKey: ["/master/warehouses"], queryFn: () => api.get<{ id: string; code: string; name: string }[]>("/master/warehouses") });
  const wcs = useQuery({ queryKey: ["/master/work-centers"], queryFn: () => api.get<{ id: string; code: string; name: string }[]>("/master/work-centers") });
  const [v, setV] = useState({ productItemId: "", warehouseId: "", workCenterId: "", qtyPlanned: "", dueDate: isoDay(new Date(Date.now() + 7 * 86400000)), priority: "3" });
  const [err, setErr] = useState<Record<string, string>>({});
  const create = useAction((b: object) => api.post<{ id: string; number: string }>("/work-orders", b), { success: (r) => `${r.number} planned`, invalidate: ["/work-orders", "/dashboard"], onSuccess: (r) => onDone(r.id) });
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setV({ ...v, [k]: e.target.value });
  return (
    <form
      noValidate
      className="grid gap-3 sm:grid-cols-2"
      onSubmit={(e) => {
        e.preventDefault();
        const errs: Record<string, string> = {};
        if (!v.productItemId) errs.productItemId = "Choose what to make";
        if (!v.warehouseId) errs.warehouseId = "Choose a warehouse";
        if (!(Number(v.qtyPlanned) > 0)) errs.qtyPlanned = "Quantity must be above 0";
        setErr(errs);
        if (!Object.keys(errs).length) create.mutate({ ...v, qtyPlanned: Number(v.qtyPlanned), priority: Number(v.priority), workCenterId: v.workCenterId || undefined, dueDate: new Date(v.dueDate).toISOString() });
      }}
    >
      <Field label="Product" error={err.productItemId}>
        <select className="input" value={v.productItemId} onChange={set("productItemId")}><option value="">Select…</option>{items.data?.data.filter((i) => i.type !== "RAW").map((i) => <option key={i.id} value={i.id}>{i.sku}</option>)}</select>
      </Field>
      <Field label="Quantity" error={err.qtyPlanned}><input className="input num" inputMode="decimal" value={v.qtyPlanned} onChange={set("qtyPlanned")} /></Field>
      <Field label="Warehouse" error={err.warehouseId}>
        <select className="input" value={v.warehouseId} onChange={set("warehouseId")}><option value="">Select…</option>{whs.data?.map((w) => <option key={w.id} value={w.id}>{w.code}</option>)}</select>
      </Field>
      <Field label="Work center">
        <select className="input" value={v.workCenterId} onChange={set("workCenterId")}><option value="">Unassigned</option>{wcs.data?.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}</select>
      </Field>
      <Field label="Due date"><input className="input" type="date" value={v.dueDate} onChange={set("dueDate")} /></Field>
      <Field label="Priority" hint="1 is most urgent"><select className="input" value={v.priority} onChange={set("priority")}>{[1, 2, 3, 4, 5].map((p) => <option key={p} value={p}>P{p}</option>)}</select></Field>
      <div className="flex justify-end sm:col-span-2"><button className="btn-primary" disabled={create.isPending}>Plan work order</button></div>
    </form>
  );
}

export default function Page() {
  return <Suspense><WorkOrders /></Suspense>;
}

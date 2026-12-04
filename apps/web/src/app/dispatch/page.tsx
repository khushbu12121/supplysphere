"use client";
import { useQuery } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { DataTable } from "@/components/DataTable";
import { ConfirmDialog, Modal } from "@/components/overlay";
import { EmptyState, Field, PageHeader, Section, Spinner, StatusBadge } from "@/components/ui";
import { api, newIdempotencyKey } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { date, dateTime, isoDay, qty } from "@/lib/format";
import { useAction, useList } from "@/lib/hooks";

interface Dispatch { id: string; number: string; customerName: string; status: string; requestedDate: string; shippedAt: string | null; carrier: string | null; trackingNumber: string | null; warehouseId: string; lines: { qty: number; batch: { batchNumber: string; status: string } }[] }
interface Avail { batchId: string; batchNumber: string; item: { sku: string; unitCode: string }; warehouseId: string; free: number; ageDays: number }

export default function DispatchPage() {
  const { can } = useAuth();
  const [status, setStatus] = useState("DRAFT,ALLOCATED,SHIPPED");
  const list = useList<Dispatch>("/dispatch", { status });
  const avail = useQuery({ queryKey: ["/dispatch/available-stock"], queryFn: () => api.get<Avail[]>("/dispatch/available-stock") });
  const [creating, setCreating] = useState(false);
  const [ship, setShip] = useState<Dispatch | null>(null);
  const [track, setTrack] = useState<Dispatch | null>(null);
  const inv = ["/dispatch", "/inventory", "/dashboard", "/batches"];
  const act = useAction(({ id, path, body }: { id: string; path: string; body?: object }) => api.post<{ trackingNumber?: string }>(`/dispatch/${id}/${path}`, body), {
    success: (r) => (r.trackingNumber ? `Shipped — tracking ${r.trackingNumber}` : "Dispatch updated"),
    invalidate: inv,
    onSuccess: () => setShip(null),
  });
  const w = can("dispatch:write");

  return (
    <>
      <PageHeader title="Dispatch" description="Only quality-released batches can be allocated. Shipping re-checks quality status, books a label with the carrier sandbox and issues stock." actions={w && <button className="btn-primary" onClick={() => setCreating(true)}>New dispatch order</button>} />
      <div className="grid gap-4 xl:grid-cols-[1fr_340px]">
        <DataTable
          {...list.tableProps}
          sort={undefined}
          rowKey={(r) => r.id}
          toolbar={<select aria-label="Status" className="input h-9 w-44" value={status} onChange={(e) => setStatus(e.target.value)}><option value="DRAFT,ALLOCATED,SHIPPED">Open & in transit</option><option value="DELIVERED">Delivered</option><option value="CANCELLED">Cancelled</option><option value="">All</option></select>}
          empty={{ title: "No dispatch orders", hint: "Create one from released finished goods." }}
          columns={[
            { key: "n", header: "Dispatch", render: (r) => <span className="font-medium">{r.number}</span> },
            { key: "c", header: "Customer", render: (r) => r.customerName },
            { key: "s", header: "Status", render: (r) => <StatusBadge status={r.status} /> },
            { key: "b", header: "Batches", render: (r) => <span className="text-[12.5px]">{r.lines.map((l) => `${l.batch.batchNumber} × ${l.qty}`).join(", ")}</span> },
            { key: "d", header: "Requested", render: (r) => date(r.requestedDate) },
            { key: "t", header: "Tracking", render: (r) => r.trackingNumber ? <button className="text-[12.5px] underline decoration-surface-line underline-offset-2" onClick={() => setTrack(r)}>{r.trackingNumber}</button> : "—" },
            {
              key: "a", header: "", render: (r) => w && (
                <div className="flex justify-end gap-1">
                  {r.status === "DRAFT" && <button className="btn-primary btn-sm" onClick={() => act.mutate({ id: r.id, path: "allocate" })}>Allocate</button>}
                  {r.status === "ALLOCATED" && <button className="btn-primary btn-sm" onClick={() => setShip(r)}>Ship</button>}
                  {r.status === "SHIPPED" && <button className="btn-secondary btn-sm" onClick={() => act.mutate({ id: r.id, path: "deliver" })}>Mark delivered</button>}
                  {["DRAFT", "ALLOCATED"].includes(r.status) && <button className="btn-ghost btn-sm text-bad-600" onClick={() => act.mutate({ id: r.id, path: "cancel" })}>Cancel</button>}
                </div>
              ),
            },
          ]}
        />
        <Section title="Ready to ship" className="h-fit">
          {avail.isLoading ? <Spinner /> : avail.data?.length ? (
            <ul className="divide-y divide-surface-line">{avail.data.map((a) => <li key={a.batchId} className="flex items-center justify-between px-4 py-2 text-[13px]"><span><span className="block font-medium">{a.batchNumber}</span><span className="text-ink-faint">{a.item?.sku} · {a.ageDays} d old</span></span><span className="num font-medium">{qty(a.free, a.item?.unitCode)}</span></li>)}</ul>
          ) : <EmptyState title="Nothing released" hint="Batches appear here after quality releases them." />}
        </Section>
      </div>
      <Modal open={creating} onClose={() => setCreating(false)} title="New dispatch order" wide><DispatchForm avail={avail.data ?? []} onDone={() => setCreating(false)} /></Modal>
      <ConfirmDialog open={!!ship} title={`Ship ${ship?.number ?? ""}`} message={<>Books a label with <strong>SANDBOX-EXPRESS</strong> (mock carrier — no real shipment) and removes the goods from stock. If a batch was put on hold since allocation, shipping is refused.</>} confirmLabel="Ship now" busy={act.isPending} onCancel={() => setShip(null)} onConfirm={() => ship && act.mutate({ id: ship.id, path: "ship", body: { carrier: "SANDBOX-EXPRESS" } })} />
      <Modal open={!!track} onClose={() => setTrack(null)} title={`Tracking ${track?.trackingNumber ?? ""}`}>{track && <Tracking id={track.id} />}</Modal>
    </>
  );
}

function Tracking({ id }: { id: string }) {
  const q = useQuery({ queryKey: ["/dispatch", id, "tracking"], queryFn: () => api.get<{ carrier: string; status: string; events: { status: string; at: string }[] }>(`/dispatch/${id}/tracking`) });
  if (q.isLoading) return <Spinner />;
  return (
    <div>
      <p className="mb-3 text-[13px] text-ink-soft">{q.data?.carrier} sandbox tracking (simulated progression).</p>
      <ol className="space-y-2 border-l-2 border-surface-line pl-4">{q.data?.events.map((e) => <li key={e.status}><StatusBadge status={e.status === "DELIVERED" ? "DELIVERED" : "SHIPPED"} label={e.status.replace(/_/g, " ").toLowerCase()} /> <span className="ml-2 text-[12.5px] text-ink-soft">{dateTime(e.at)}</span></li>)}</ol>
    </div>
  );
}

function DispatchForm({ avail, onDone }: { avail: Avail[]; onDone: () => void }) {
  const [key] = useState(() => newIdempotencyKey("dsp"));
  const [v, setV] = useState({ customerName: "", shipToAddress: "", requestedDate: isoDay(new Date(Date.now() + 3 * 86400000)) });
  const [lines, setLines] = useState([{ batchId: "", qty: "" }]);
  const [err, setErr] = useState("");
  const create = useAction((b: object) => api.post<{ number: string }>("/dispatch", b, { "Idempotency-Key": key }), { success: (r) => `${r.number} created — allocate it to reserve the stock`, invalidate: ["/dispatch"], onSuccess: onDone });
  return (
    <form className="space-y-3" onSubmit={(e) => {
      e.preventDefault();
      const ls = lines.filter((l) => l.batchId).map((l) => ({ batchId: l.batchId, qty: Number(l.qty) }));
      const whs = new Set(ls.map((l) => avail.find((a) => a.batchId === l.batchId)?.warehouseId));
      if (v.customerName.trim().length < 2 || v.shipToAddress.trim().length < 5) return setErr("Enter the customer and a full delivery address");
      if (!ls.length || ls.some((l) => !(l.qty > 0))) return setErr("Add at least one batch with a quantity above 0");
      const over = ls.find((l) => l.qty > (avail.find((a) => a.batchId === l.batchId)?.free ?? 0));
      if (over) return setErr(`Only ${avail.find((a) => a.batchId === over.batchId)?.free} free in that batch`);
      if (whs.size > 1) return setErr("All batches must ship from the same warehouse");
      setErr("");
      create.mutate({ ...v, requestedDate: new Date(v.requestedDate).toISOString(), warehouseId: [...whs][0], lines: ls });
    }}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Customer"><input className="input" value={v.customerName} onChange={(e) => setV({ ...v, customerName: e.target.value })} /></Field>
        <Field label="Requested ship date"><input className="input" type="date" value={v.requestedDate} onChange={(e) => setV({ ...v, requestedDate: e.target.value })} /></Field>
      </div>
      <Field label="Delivery address"><input className="input" value={v.shipToAddress} onChange={(e) => setV({ ...v, shipToAddress: e.target.value })} /></Field>
      <div className="label">Released batches</div>
      {lines.map((l, i) => (
        <div key={i} className="grid grid-cols-[1fr_100px_32px] gap-2">
          <select aria-label={`Batch ${i + 1}`} className="input" value={l.batchId} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, batchId: e.target.value } : x)))}>
            <option value="">Choose batch…</option>
            {avail.map((a) => <option key={a.batchId} value={a.batchId}>{a.batchNumber} — {a.item?.sku} ({a.free} free)</option>)}
          </select>
          <input aria-label={`Qty ${i + 1}`} className="input num" placeholder="Qty" value={l.qty} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))} />
          <button type="button" className="btn-ghost btn-sm h-9" aria-label="Remove line" disabled={lines.length === 1} onClick={() => setLines(lines.filter((_, j) => j !== i))}><Trash2 className="h-4 w-4" /></button>
        </div>
      ))}
      <button type="button" className="btn-ghost btn-sm" onClick={() => setLines([...lines, { batchId: "", qty: "" }])}><Plus className="h-4 w-4" /> Add batch</button>
      {err && <p role="alert" className="text-[13px] text-bad-600">{err}</p>}
      <div className="flex justify-end"><button className="btn-primary" disabled={create.isPending}>Create dispatch order</button></div>
    </form>
  );
}

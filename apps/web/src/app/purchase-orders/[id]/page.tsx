"use client";
import { useQuery } from "@tanstack/react-query";
import { FileCode2 } from "lucide-react";
import Link from "next/link";
import { use, useState } from "react";
import { ConfirmDialog, Modal, useToast } from "@/components/overlay";
import { ErrorState, Field, KeyValue, PageHeader, Section, Spinner, StatusBadge } from "@/components/ui";
import { api, errorText, newIdempotencyKey } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { date, dateTime, isoDay, money, qty } from "@/lib/format";
import { useAction } from "@/lib/hooks";

interface Line { id: string; lineNo: number; itemId: string; qtyOrdered: number; qtyReceived: number; unitPrice: number; item: { sku: string; name: string; unitCode: string } }
interface Po {
  id: string; number: string; status: string; orderDate: string; expectedDate: string; promisedDate: string | null; totalAmount: number; notes: string | null; createdById: string; approvedAt: string | null;
  supplier: { id: string; code: string; name: string; status: string }; warehouseId: string; lines: Line[];
  receipts: { id: string; number: string; deliveryNote: string; receivedAt: string; lines: { poLineId: string; qtyReceived: number; qtyRejected: number; lotNumber: string }[] }[];
}

type Act = { path: string; label: string; confirm?: string; danger?: boolean; body?: object };

export default function PoDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { user, can } = useAuth();
  const toast = useToast();
  const q = useQuery({ queryKey: ["/purchase-orders", id], queryFn: () => api.get<Po>(`/purchase-orders/${id}`) });
  const [pending, setPending] = useState<Act | null>(null);
  const [receiving, setReceiving] = useState(false);
  const [ack, setAck] = useState(false);
  const act = useAction((a: Act) => api.post(`/purchase-orders/${id}/${a.path}`, a.body), { success: "Purchase order updated", invalidate: ["/purchase-orders", "/dashboard"], onSuccess: () => setPending(null) });

  if (q.isLoading) return <Spinner />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  const po = q.data!;
  const s = po.status;
  const overLimit = user!.role !== "ADMIN" && po.totalAmount > user!.approvalLimit;

  const actions: Act[] = [];
  if (can("po:write") && s === "DRAFT") actions.push({ path: "submit", label: "Submit for approval" });
  if (can("po:approve") && s === "PENDING_APPROVAL") {
    actions.push({ path: "approve", label: "Approve", confirm: overLimit ? `This PO (${money(po.totalAmount)}) exceeds your approval limit of ${money(user!.approvalLimit)}. The server will refuse it.` : `Approve ${po.number} for ${money(po.totalAmount)}?` });
    actions.push({ path: "reject", label: "Return to draft", body: { reason: "Returned for changes by approver" } });
  }
  if (can("po:write") && s === "APPROVED") actions.push({ path: "send", label: "Send to supplier", confirm: "Transmits the order to the supplier's system (sandbox) and notifies them." });
  if (can("po:write") && ["DRAFT", "PENDING_APPROVAL", "APPROVED", "SENT", "ACKNOWLEDGED"].includes(s) && !po.receipts.length) actions.push({ path: "cancel", label: "Cancel order", danger: true, confirm: `Cancel ${po.number}? The supplier will no longer deliver against it.` });
  if (can("po:write") && ["PARTIALLY_RECEIVED", "RECEIVED"].includes(s)) actions.push({ path: "close", label: "Close order", confirm: s === "PARTIALLY_RECEIVED" ? "Short-close this order. Undelivered quantities will be cancelled." : "Close this fully received order." });

  return (
    <>
      <PageHeader
        title={po.number}
        description={`${po.supplier.name} · ordered ${date(po.orderDate)}`}
        actions={
          <>
            <StatusBadge status={s} />
            {user!.role !== "SUPPLIER" && (
              <button className="btn-ghost btn-sm" onClick={async () => {
                try {
                  const t = await api.text(`/integrations/edi/purchase-orders/${po.id}`);
                  const url = URL.createObjectURL(new Blob([t], { type: "text/plain" }));
                  Object.assign(document.createElement("a"), { href: url, download: `${po.number}.edi` }).click();
                } catch (e) { toast.error(errorText(e)); }
              }}>
                <FileCode2 className="h-4 w-4" /> EDI 850
              </button>
            )}
            {can("po:acknowledge") && s === "SENT" && <button className="btn-primary" onClick={() => setAck(true)}>Acknowledge</button>}
            {can("receipt:write") && ["SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"].includes(s) && <button className="btn-primary" onClick={() => setReceiving(true)}>Receive goods</button>}
            {actions.map((a) => (
              <button key={a.path} className={a.danger ? "btn-secondary text-bad-600" : a.path === "approve" || a.path === "submit" || a.path === "send" ? "btn-primary" : "btn-secondary"} onClick={() => (a.confirm ? setPending(a) : act.mutate(a))} disabled={act.isPending}>
                {a.label}
              </button>
            ))}
          </>
        }
      />
      <div className="grid gap-4">
        <Section title="Order">
          <KeyValue items={[
            ["Supplier", user!.role === "SUPPLIER" ? po.supplier.name : <Link className="underline decoration-surface-line underline-offset-2" href="/suppliers">{po.supplier.code}</Link>],
            ["Expected delivery", date(po.expectedDate)],
            ["Supplier promised", date(po.promisedDate)],
            ["Order value", money(po.totalAmount)],
            ["Approved", po.approvedAt ? dateTime(po.approvedAt) : "Not yet"],
            ["Notes", po.notes ?? "—"],
          ]} />
        </Section>
        <Section title="Lines">
          <div className="overflow-x-auto">
            <table className="w-full text-[13.5px]">
              <thead><tr><th className="th">#</th><th className="th">Item</th><th className="th text-right">Ordered</th><th className="th text-right">Received</th><th className="th text-right">Unit price</th><th className="th text-right">Line total</th><th className="th">Progress</th></tr></thead>
              <tbody>
                {po.lines.map((l) => {
                  const p = Math.min(100, (l.qtyReceived / l.qtyOrdered) * 100);
                  return (
                    <tr key={l.id}>
                      <td className="td num">{l.lineNo}</td>
                      <td className="td"><div className="font-medium">{l.item.sku}</div><div className="text-[12px] text-ink-faint">{l.item.name}</div></td>
                      <td className="td num text-right">{qty(l.qtyOrdered, l.item.unitCode)}</td>
                      <td className="td num text-right">{qty(l.qtyReceived)}</td>
                      <td className="td num text-right">{money(l.unitPrice)}</td>
                      <td className="td num text-right">{money(l.qtyOrdered * l.unitPrice)}</td>
                      <td className="td w-40"><div className="h-1.5 rounded bg-surface-sunken" role="progressbar" aria-valuenow={Math.round(p)} aria-valuemin={0} aria-valuemax={100}><div className="h-1.5 rounded bg-graphite-700" style={{ width: `${p}%` }} /></div></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Section>
        {user!.role !== "SUPPLIER" && (
          <Section title={`Goods receipts (${po.receipts.length})`}>
            {po.receipts.length ? (
              <table className="w-full text-[13.5px]">
                <thead><tr><th className="th">GRN</th><th className="th">Delivery note</th><th className="th">Received</th><th className="th">Lots</th><th className="th text-right">Accepted</th><th className="th text-right">Rejected</th></tr></thead>
                <tbody>
                  {po.receipts.map((r) => (
                    <tr key={r.id}>
                      <td className="td font-medium">{r.number}</td>
                      <td className="td">{r.deliveryNote}</td>
                      <td className="td">{dateTime(r.receivedAt)}</td>
                      <td className="td text-[12.5px] text-ink-soft">{r.lines.map((l) => l.lotNumber).join(", ")}</td>
                      <td className="td num text-right">{qty(r.lines.reduce((s, l) => s + l.qtyReceived, 0))}</td>
                      <td className="td num text-right">{qty(r.lines.reduce((s, l) => s + l.qtyRejected, 0))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <p className="px-4 py-4 text-ink-soft">Nothing received yet.</p>}
          </Section>
        )}
      </div>

      <ConfirmDialog open={!!pending} title={pending?.label ?? ""} message={pending?.confirm} confirmLabel={pending?.label ?? "Confirm"} danger={pending?.danger} busy={act.isPending} onCancel={() => setPending(null)} onConfirm={() => pending && act.mutate(pending)} />
      <Modal open={receiving} onClose={() => setReceiving(false)} title={`Receive against ${po.number}`} wide>
        <ReceiveForm po={po} onDone={() => setReceiving(false)} />
      </Modal>
      <Modal open={ack} onClose={() => setAck(false)} title="Acknowledge order">
        <AckForm po={po} onDone={() => setAck(false)} />
      </Modal>
    </>
  );
}

function AckForm({ po, onDone }: { po: Po; onDone: () => void }) {
  const [d, setD] = useState(isoDay(new Date(po.expectedDate)));
  const a = useAction(() => api.post(`/purchase-orders/${po.id}/acknowledge`, { promisedDate: new Date(d).toISOString() }), { success: "Order acknowledged", invalidate: ["/purchase-orders", "/dashboard"], onSuccess: onDone });
  return (
    <form onSubmit={(e) => { e.preventDefault(); a.mutate(undefined); }} className="space-y-3">
      <Field label="We will deliver by" hint={`Requested date: ${date(po.expectedDate)}`}>
        <input className="input" type="date" value={d} min={isoDay(new Date())} onChange={(e) => setD(e.target.value)} required />
      </Field>
      <div className="flex justify-end"><button className="btn-primary" disabled={a.isPending}>Acknowledge order</button></div>
    </form>
  );
}

function ReceiveForm({ po, onDone }: { po: Po; onDone: () => void }) {
  // One idempotency key per open form: a double-submit or network retry can't post twice.
  const [key] = useState(() => newIdempotencyKey("grn"));
  const [note, setNote] = useState("");
  const [lines, setLines] = useState(po.lines.map((l) => ({ poLineId: l.id, qtyReceived: String(Math.max(0, l.qtyOrdered - l.qtyReceived)), qtyRejected: "0", lotNumber: "" })));
  const [err, setErr] = useState("");
  const post = useAction(
    (b: object) => api.post<{ number: string }>(`/purchase-orders/${po.id}/receipts`, b, { "Idempotency-Key": key }),
    { success: (r) => `${r.number} posted to stock`, invalidate: ["/purchase-orders", "/inventory", "/goods-receipts", "/dashboard"], onSuccess: onDone },
  );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (note.trim().length < 3) return setErr("Enter the supplier's delivery note number");
        const ls = lines.map((l) => ({ poLineId: l.poLineId, qtyReceived: Number(l.qtyReceived || 0), qtyRejected: Number(l.qtyRejected || 0), lotNumber: l.lotNumber || undefined })).filter((l) => l.qtyReceived + l.qtyRejected > 0);
        if (!ls.length) return setErr("Enter a received quantity on at least one line");
        if (ls.some((l) => l.qtyReceived < 0 || l.qtyRejected < 0)) return setErr("Quantities can't be negative");
        setErr("");
        post.mutate({ deliveryNote: note.trim(), lines: ls });
      }}
    >
      <Field label="Supplier delivery note" error={err} hint="Each delivery note can be booked only once per order.">
        <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. DN-48213" />
      </Field>
      <table className="mt-3 w-full text-[13px]">
        <thead><tr><th className="th">Item</th><th className="th text-right">Open</th><th className="th">Accepted</th><th className="th">Rejected</th><th className="th">Supplier lot</th></tr></thead>
        <tbody>
          {po.lines.map((l, i) => (
            <tr key={l.id}>
              <td className="td"><span className="font-medium">{l.item.sku}</span></td>
              <td className="td num text-right">{qty(l.qtyOrdered - l.qtyReceived, l.item.unitCode)}</td>
              <td className="td"><input aria-label={`Accepted qty ${l.item.sku}`} className="input num h-8 w-24" inputMode="decimal" value={lines[i].qtyReceived} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, qtyReceived: e.target.value } : x)))} /></td>
              <td className="td"><input aria-label={`Rejected qty ${l.item.sku}`} className="input num h-8 w-20" inputMode="decimal" value={lines[i].qtyRejected} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, qtyRejected: e.target.value } : x)))} /></td>
              <td className="td"><input aria-label={`Lot ${l.item.sku}`} className="input h-8" placeholder="auto" value={lines[i].lotNumber} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, lotNumber: e.target.value } : x)))} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-4 flex justify-end"><button className="btn-primary" disabled={post.isPending}>{post.isPending ? "Posting…" : "Post goods receipt"}</button></div>
    </form>
  );
}

"use client";
import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import { Check } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, use, useState } from "react";
import { ConfirmDialog, Modal } from "@/components/overlay";
import { TraceView } from "@/components/TraceView";
import { ErrorState, Field, KeyValue, PageHeader, Section, Spinner, StatusBadge } from "@/components/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { date, dateTime, qty } from "@/lib/format";
import { useAction } from "@/lib/hooks";

interface Wo {
  id: string; number: string; status: string; qtyPlanned: number; qtyProduced: number; qtyScrapped: number; priority: number; dueDate: string; startedAt: string | null; completedAt: string | null; failureReason: string | null;
  bom: { version: number; product: { sku: string; name: string; unitCode: string } }; workCenter: { code: string; name: string } | null;
  reservations: { id: string; qtyRequired: number; qtyReserved: number; qtyConsumed: number; status: string; item: { sku: string; unitCode: string } }[];
  batches: { id: string; batchNumber: string; qtyProduced: number; qtyScrapped: number; status: string; producedAt: string }[];
  availability: { sku: string; unitCode: string; required: number; available: number; shortage: number }[];
}

const STEPS = [["PLANNED", "Planned"], ["MATERIALS_RESERVED", "Materials reserved"], ["RELEASED", "Released"], ["IN_PROGRESS", "In production"], ["COMPLETED", "Completed"]] as const;

function Detail({ id }: { id: string }) {
  const { can } = useAuth();
  const router = useRouter();
  const sp = useSearchParams();
  const q = useQuery({ queryKey: ["/work-orders", id], queryFn: () => api.get<Wo>(`/work-orders/${id}`) });
  const [confirm, setConfirm] = useState<{ path: string; label: string; msg: string; danger?: boolean } | null>(null);
  const [output, setOutput] = useState(false);
  const [fail, setFail] = useState(false);
  const [trace, setTrace] = useState<string | null>(sp.get("batch"));
  const inv = ["/work-orders", "/inventory", "/dashboard", "/batches", "/planning"];
  const act = useAction((p: { path: string; body?: object }) => api.post<{ id: string; number?: string }>(`/work-orders/${id}/${p.path}`, p.body), { success: "Work order updated", invalidate: inv, onSuccess: () => setConfirm(null) });
  const recover = useAction(() => api.post<{ id: string; number: string }>(`/work-orders/${id}/recover`), { success: (r) => `Replacement ${r.number} planned`, invalidate: inv, onSuccess: (r) => router.push(`/work-orders/${r.id}`) });

  if (q.isLoading) return <Spinner />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  const wo = q.data!;
  const s = wo.status;
  const stepIdx = STEPS.findIndex(([k]) => k === s);
  const short = wo.availability.filter((a) => a.shortage > 0);

  return (
    <>
      <PageHeader
        title={wo.number}
        description={`${wo.bom.product.sku} — ${wo.bom.product.name} · BOM v${wo.bom.version}`}
        actions={
          <>
            {can("wo:plan") && s === "PLANNED" && <button className="btn-primary" disabled={act.isPending} onClick={() => act.mutate({ path: "reserve" })}>Reserve materials</button>}
            {can("wo:plan") && s === "MATERIALS_RESERVED" && <><button className="btn-secondary" onClick={() => act.mutate({ path: "unreserve" })}>Release reservation</button><button className="btn-primary" onClick={() => act.mutate({ path: "release" })}>Release to floor</button></>}
            {can("wo:execute") && s === "RELEASED" && <button className="btn-primary" onClick={() => act.mutate({ path: "start" })}>Start production</button>}
            {can("wo:execute") && s === "IN_PROGRESS" && <><button className="btn-primary" onClick={() => setOutput(true)}>Record output</button><button className="btn-secondary" disabled={!wo.qtyProduced} onClick={() => setConfirm({ path: "complete", label: "Complete work order", msg: "Unconsumed reserved material is returned to free stock." })}>Complete</button></>}
            {can("wo:execute") && ["RELEASED", "IN_PROGRESS"].includes(s) && <button className="btn-secondary text-bad-600" onClick={() => setFail(true)}>Report failure</button>}
            {can("wo:plan") && ["PLANNED", "MATERIALS_RESERVED", "RELEASED"].includes(s) && <button className="btn-ghost text-bad-600" onClick={() => setConfirm({ path: "cancel", label: "Cancel work order", msg: "Reserved materials are released back to stock.", danger: true })}>Cancel</button>}
            {can("wo:plan") && s === "FAILED" && <button className="btn-primary" onClick={() => recover.mutate(undefined)}>Re-plan remaining {qty(wo.qtyPlanned - wo.qtyProduced)}</button>}
          </>
        }
      />

      {["CANCELLED", "FAILED"].includes(s) ? (
        <div className={clsx("mb-4 rounded-lg border px-4 py-3", s === "FAILED" ? "border-bad-600/30 bg-bad-50 text-bad-700" : "border-surface-line bg-surface-sunken")}>
          <StatusBadge status={s} /> {wo.failureReason && <span className="ml-2">{wo.failureReason}</span>}
        </div>
      ) : (
        <ol className="mb-4 flex overflow-x-auto rounded-lg border border-surface-line bg-surface-raised" aria-label="Work order progress">
          {STEPS.map(([k, label], i) => {
            const done = i < stepIdx || s === "CLOSED";
            const cur = i === stepIdx;
            return (
              <li key={k} className={clsx("flex min-w-[150px] flex-1 items-center gap-2 border-r border-surface-line px-3 py-2.5 text-[13px] last:border-0", cur && "bg-amber-50")} aria-current={cur ? "step" : undefined}>
                <span className={clsx("flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-semibold", done ? "bg-graphite-700 text-white" : cur ? "bg-amber-500 text-graphite-950" : "bg-surface-sunken text-ink-faint")}>{done ? <Check className="h-3 w-3" /> : i + 1}</span>
                <span className={clsx(cur ? "font-semibold" : done ? "text-ink" : "text-ink-faint")}>{label}</span>
              </li>
            );
          })}
        </ol>
      )}

      <div className="grid gap-4">
        <Section title="Order">
          <KeyValue items={[["Planned", qty(wo.qtyPlanned, wo.bom.product.unitCode)], ["Produced (good)", qty(wo.qtyProduced)], ["Scrapped", qty(wo.qtyScrapped)], ["Due", date(wo.dueDate)], ["Work center", wo.workCenter ? `${wo.workCenter.code} — ${wo.workCenter.name}` : "Unassigned"], ["Priority", `P${wo.priority}`], ["Started", dateTime(wo.startedAt)], ["Completed", dateTime(wo.completedAt)]]} />
        </Section>
        {s === "PLANNED" ? (
          <Section title={short.length ? `Material check — ${short.length} short` : "Material check — all available"}>
            <table className="w-full text-[13.5px]">
              <thead><tr><th className="th">Component</th><th className="th text-right">Required</th><th className="th text-right">Free stock</th><th className="th text-right">Short</th></tr></thead>
              <tbody>{wo.availability.map((a) => <tr key={a.sku} className={a.shortage ? "bg-bad-50" : ""}><td className="td font-medium">{a.sku}</td><td className="td num text-right">{qty(a.required, a.unitCode)}</td><td className="td num text-right">{qty(a.available)}</td><td className={clsx("td num text-right", a.shortage && "font-medium text-bad-600")}>{a.shortage ? qty(a.shortage) : "—"}</td></tr>)}</tbody>
            </table>
          </Section>
        ) : (
          <Section title="Reserved materials">
            <table className="w-full text-[13.5px]">
              <thead><tr><th className="th">Component</th><th className="th text-right">Reserved</th><th className="th text-right">Consumed</th><th className="th">Status</th></tr></thead>
              <tbody>{wo.reservations.map((r) => <tr key={r.id}><td className="td font-medium">{r.item?.sku}</td><td className="td num text-right">{qty(r.qtyReserved, r.item?.unitCode)}</td><td className="td num text-right">{qty(r.qtyConsumed)}</td><td className="td"><StatusBadge status={r.status} /></td></tr>)}</tbody>
            </table>
          </Section>
        )}
        <Section title={`Production batches (${wo.batches.length})`}>
          {wo.batches.length ? (
            <table className="w-full text-[13.5px]">
              <thead><tr><th className="th">Batch</th><th className="th">Recorded</th><th className="th text-right">Good</th><th className="th text-right">Scrap</th><th className="th">Quality</th><th className="th" /></tr></thead>
              <tbody>{wo.batches.map((b) => <tr key={b.id}><td className="td font-medium">{b.batchNumber}</td><td className="td">{dateTime(b.producedAt)}</td><td className="td num text-right">{qty(b.qtyProduced)}</td><td className="td num text-right">{qty(b.qtyScrapped)}</td><td className="td"><StatusBadge status={b.status} /></td><td className="td text-right"><button className="btn-ghost btn-sm" onClick={() => setTrace(b.id)}>Trace</button></td></tr>)}</tbody>
            </table>
          ) : <p className="px-4 py-4 text-ink-soft">No output recorded yet.</p>}
        </Section>
      </div>

      <ConfirmDialog open={!!confirm} title={confirm?.label ?? ""} message={confirm?.msg} confirmLabel={confirm?.label ?? ""} danger={confirm?.danger} busy={act.isPending} onCancel={() => setConfirm(null)} onConfirm={() => confirm && act.mutate({ path: confirm.path })} />
      <Modal open={output} onClose={() => setOutput(false)} title="Record production output"><OutputForm wo={wo} onDone={() => setOutput(false)} /></Modal>
      <Modal open={fail} onClose={() => setFail(false)} title="Report work order failure"><FailForm id={wo.id} onDone={() => setFail(false)} /></Modal>
      <Modal open={!!trace} onClose={() => setTrace(null)} title="Batch traceability" wide>{trace && <TraceView batchId={trace} />}</Modal>
    </>
  );
}

function OutputForm({ wo, onDone }: { wo: Wo; onDone: () => void }) {
  const remaining = wo.qtyPlanned - wo.qtyProduced - wo.qtyScrapped;
  const [good, setGood] = useState(String(Math.max(0, remaining)));
  const [scrap, setScrap] = useState("0");
  const [batch, setBatch] = useState("");
  const [err, setErr] = useState("");
  const a = useAction((b: object) => api.post<{ batchNumber: string }>(`/work-orders/${wo.id}/output`, b), { success: (r) => `Batch ${r.batchNumber} recorded — awaiting quality inspection`, invalidate: ["/work-orders", "/inventory", "/batches", "/dashboard"], onSuccess: onDone });
  return (
    <form className="space-y-3" onSubmit={(e) => {
      e.preventDefault();
      const g = Number(good), sc = Number(scrap);
      if (Number.isNaN(g) || Number.isNaN(sc) || g < 0 || sc < 0 || g + sc <= 0) return setErr("Enter good and/or scrap quantities above 0");
      setErr("");
      a.mutate({ qtyGood: g, qtyScrap: sc, batchNumber: batch.trim() || undefined });
    }}>
      <p className="text-[13px] text-ink-soft">Components are back-flushed from this order's reservation, oldest lot first, and the batch enters quarantine until quality releases it. {qty(remaining)} still to make.</p>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Good quantity" error={err}><input className="input num" inputMode="decimal" value={good} onChange={(e) => setGood(e.target.value)} /></Field>
        <Field label="Scrap quantity"><input className="input num" inputMode="decimal" value={scrap} onChange={(e) => setScrap(e.target.value)} /></Field>
      </div>
      <Field label="Batch number" hint="Leave blank to assign the next number"><input className="input" value={batch} onChange={(e) => setBatch(e.target.value)} /></Field>
      <div className="flex justify-end"><button className="btn-primary" disabled={a.isPending}>Record batch</button></div>
    </form>
  );
}

function FailForm({ id, onDone }: { id: string; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const a = useAction((b: object) => api.post(`/work-orders/${id}/fail`, b), { success: "Work order marked failed; reservations released", invalidate: ["/work-orders", "/inventory", "/dashboard"], onSuccess: onDone });
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); a.mutate({ reason }); }}>
      <Field label="What happened?" hint="Recorded on the work order and shown in Operations." error={reason && reason.trim().length < 5 ? "Describe the failure in at least 5 characters" : undefined}>
        <textarea className="input h-24 py-2" value={reason} onChange={(e) => setReason(e.target.value)} />
      </Field>
      <div className="flex justify-end"><button className="btn-danger" disabled={a.isPending || reason.trim().length < 5}>Mark as failed</button></div>
    </form>
  );
}

export default function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <Suspense><Detail id={id} /></Suspense>;
}

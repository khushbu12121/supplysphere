"use client";
import { useState } from "react";
import { DataTable } from "@/components/DataTable";
import { ConfirmDialog, Modal } from "@/components/overlay";
import { TraceView } from "@/components/TraceView";
import { Field, PageHeader, StatusBadge, Tabs } from "@/components/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { dateTime, qty } from "@/lib/format";
import { useAction, useList } from "@/lib/hooks";

interface Batch { id: string; batchNumber: string; status: string; qtyProduced: number; qtyScrapped: number; qtyRemaining: number; producedAt: string; item: { sku: string; name: string }; workOrder: { number: string }; inspections: { result: string; notes: string | null }[] }

/** Mirrors the server's QC_RULES — the server is the authority; this only shapes the buttons. */
const ALLOWED: Record<string, { result: string; label: string }[]> = {
  PENDING_QC: [{ result: "PASS", label: "Pass" }, { result: "HOLD", label: "Hold" }, { result: "FAIL", label: "Reject" }],
  ON_HOLD: [{ result: "PASS", label: "Pass" }, { result: "FAIL", label: "Reject" }],
  PASSED: [{ result: "RELEASE", label: "Release for dispatch" }, { result: "HOLD", label: "Hold" }, { result: "FAIL", label: "Reject" }],
  RELEASED: [{ result: "HOLD", label: "Hold (recall)" }],
  REJECTED: [],
};

type Tab = "PENDING_QC,PASSED" | "ON_HOLD" | "RELEASED" | "REJECTED";

export default function QualityPage() {
  const { can } = useAuth();
  const [tab, setTab] = useState<Tab>("PENDING_QC,PASSED");
  const list = useList<Batch>("/batches", { status: tab });
  const [inspect, setInspect] = useState<{ b: Batch; result: string } | null>(null);
  const [trace, setTrace] = useState<string | null>(null);
  const [scrap, setScrap] = useState<Batch | null>(null);
  const doScrap = useAction((id: string) => api.post<{ qty: number }>(`/quality/batches/${id}/scrap`), { success: (r) => `Scrapped ${r.qty} units`, invalidate: ["/batches", "/inventory", "/dashboard"], onSuccess: () => setScrap(null) });

  return (
    <>
      <PageHeader title="Quality" description="Finished batches sit in quarantine until released. Held or rejected stock can never be allocated or shipped." />
      <Tabs value={tab} onChange={setTab} tabs={[{ id: "PENDING_QC,PASSED", label: "Awaiting decision" }, { id: "ON_HOLD", label: "On hold" }, { id: "RELEASED", label: "Released" }, { id: "REJECTED", label: "Rejected" }]} />
      <DataTable
        {...list.tableProps}
        sort={undefined}
        rowKey={(r) => r.id}
        search={{ ...list.tableProps.search, placeholder: "Batch number" }}
        empty={{ title: "No batches in this queue" }}
        columns={[
          { key: "batch", header: "Batch", render: (r) => <button className="font-medium underline decoration-surface-line underline-offset-2" onClick={() => setTrace(r.id)}>{r.batchNumber}</button> },
          { key: "item", header: "Product", render: (r) => r.item?.sku },
          { key: "wo", header: "Work order", render: (r) => r.workOrder.number },
          { key: "status", header: "Status", render: (r) => <StatusBadge status={r.status} /> },
          { key: "qty", header: "In stock", align: "right", render: (r) => qty(r.qtyRemaining) },
          { key: "at", header: "Produced", render: (r) => dateTime(r.producedAt) },
          { key: "last", header: "Last finding", render: (r) => <span className="line-clamp-1 max-w-[28ch] text-[12.5px] text-ink-soft">{r.inspections[0]?.notes ?? "—"}</span> },
          {
            key: "act", header: "", render: (r) => can("quality:inspect") && (
              <div className="flex justify-end gap-1">
                {ALLOWED[r.status]?.map((a) => (
                  <button key={a.result} className={a.result === "PASS" || a.result === "RELEASE" ? "btn-primary btn-sm" : a.result === "FAIL" ? "btn-secondary btn-sm text-bad-600" : "btn-secondary btn-sm"} onClick={() => setInspect({ b: r, result: a.result })}>{a.label}</button>
                ))}
                {r.status === "REJECTED" && r.qtyRemaining > 0 && <button className="btn-secondary btn-sm" onClick={() => setScrap(r)}>Scrap</button>}
              </div>
            ),
          },
        ]}
      />
      <Modal open={!!inspect} onClose={() => setInspect(null)} title={inspect ? `${inspect.b.batchNumber}: ${ALLOWED[inspect.b.status]?.find((a) => a.result === inspect.result)?.label}` : ""}>
        {inspect && <InspectForm batch={inspect.b} result={inspect.result} onDone={() => setInspect(null)} />}
      </Modal>
      <Modal open={!!trace} onClose={() => setTrace(null)} title="Batch traceability" wide>{trace && <TraceView batchId={trace} />}</Modal>
      <ConfirmDialog open={!!scrap} title="Scrap rejected batch" danger message={`Removes ${scrap?.qtyRemaining} units of ${scrap?.batchNumber} from stock with a scrap entry in the ledger.`} confirmLabel="Scrap batch" busy={doScrap.isPending} onCancel={() => setScrap(null)} onConfirm={() => scrap && doScrap.mutate(scrap.id)} />
    </>
  );
}

function InspectForm({ batch, result, onDone }: { batch: Batch; result: string; onDone: () => void }) {
  const [sample, setSample] = useState("5");
  const [defects, setDefects] = useState("0");
  const [notes, setNotes] = useState("");
  const needsReason = result === "FAIL" || result === "HOLD";
  const verb = { PASS: "Passed", FAIL: "Rejected", HOLD: "Put on hold", RELEASE: "Released" }[result];
  const a = useAction((b: object) => api.post(`/quality/batches/${batch.id}/inspections`, b), { success: `${batch.batchNumber}: ${verb}`, invalidate: ["/batches", "/dashboard", "/dispatch"], onSuccess: onDone });
  const invalid = Number(defects) > Number(sample) ? "Defects can't exceed the sample size" : needsReason && notes.trim().length < 5 ? "Give the reason (at least 5 characters)" : "";
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (!invalid) a.mutate({ result, sampleSize: Number(sample), defects: Number(defects), notes: notes.trim() || undefined }); }}>
      {result !== "RELEASE" && (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Sample size"><input className="input num" inputMode="numeric" value={sample} onChange={(e) => setSample(e.target.value)} /></Field>
          <Field label="Defective units"><input className="input num" inputMode="numeric" value={defects} onChange={(e) => setDefects(e.target.value)} /></Field>
        </div>
      )}
      <Field label={needsReason ? "Reason" : "Notes (optional)"} error={invalid || undefined}><textarea className="input h-20 py-2" value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
      <div className="flex justify-end"><button className={result === "FAIL" ? "btn-danger" : "btn-primary"} disabled={a.isPending || !!invalid}>{verb === "Put on hold" ? "Put on hold" : result === "FAIL" ? "Reject batch" : result === "RELEASE" ? "Release batch" : "Pass batch"}</button></div>
    </form>
  );
}

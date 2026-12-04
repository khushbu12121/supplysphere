"use client";
import { useQuery } from "@tanstack/react-query";
import { Download, Upload } from "lucide-react";
import { useState } from "react";
import { useToast } from "@/components/overlay";
import { ScanBox } from "@/components/Scanner";
import { Field, PageHeader, Section, StatusBadge } from "@/components/ui";
import { api, ApiError, errorText } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { downloadCsv } from "@/lib/download";
import { dateTime } from "@/lib/format";
import { useAction } from "@/lib/hooks";

const SAMPLE_ITEMS = "sku,name,type,unitCode,standardCost,leadTimeDays\nRM-GASKET-01,Nitrile gasket 40mm,RAW,EA,12.5,6\nRM-GREASE-LI,Lithium grease,RAW,KG,310,4\n";
const SAMPLE_ASN = "ISA*SUP-ALUCO*SUPPLYSPHERE*20261204~\nBSN*ASN-90001*PO-000113~\nLIN*1*RM-ALU-TUBE*QTY*120*LOT*HEAT-9001~\nSE*4~";

interface ImportResult { totalRows: number; valid: number; imported: number; created?: number; updated?: number; dryRun: boolean; errors: { row: number; errors: string[] }[] }

export default function IntegrationsPage() {
  const { can } = useAuth();
  const toast = useToast();
  return (
    <>
      <PageHeader title="Integrations" description="File exchange and partner connections. Supplier API and carrier are sandbox mocks — no real partner systems are contacted." />
      <div className="grid gap-4 xl:grid-cols-2">
        <Section title="Export data (CSV)">
          <div className="flex flex-wrap gap-2 px-4 py-4">
            {["items", "suppliers", "stock", "ledger"].map((e) => <button key={e} className="btn-secondary" onClick={() => downloadCsv(e, toast.error)}><Download className="h-4 w-4" /> {e[0].toUpperCase() + e.slice(1)}</button>)}
          </div>
        </Section>
        <Section title="Scan a barcode or QR code">
          <div className="px-4 py-4">
            <p className="mb-2 text-[13px] text-ink-soft">Works with handheld scanners (they type and press Enter), manual entry, or the device camera where the browser supports barcode detection.</p>
            <ScanBox />
          </div>
        </Section>
        {can("integration:write") && <CsvImport />}
        {can("receipt:write") && <AsnImport />}
        {can("integration:write") && <Jobs />}
      </div>
    </>
  );
}

function CsvImport() {
  const [entity, setEntity] = useState("items");
  const [text, setText] = useState(SAMPLE_ITEMS);
  const [res, setRes] = useState<ImportResult | null>(null);
  const toast = useToast();
  async function run(dryRun: boolean) {
    try {
      const r = await api.postText<ImportResult>(`/integrations/import/${entity}${dryRun ? "?dryRun=true" : ""}`, text, "text/csv");
      setRes(r.data);
      if (!dryRun) toast.ok(`Imported ${r.data.imported} ${entity} (${r.data.created} new, ${r.data.updated} updated)`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 422) setRes((e.body.details as ImportResult) ?? null);
      toast.error(errorText(e));
    }
  }
  return (
    <Section title="Import master data (CSV)">
      <div className="space-y-3 px-4 py-4">
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Data type"><select className="input w-40" value={entity} onChange={(e) => setEntity(e.target.value)}><option value="items">Items</option><option value="suppliers">Suppliers</option></select></Field>
          <label className="btn-secondary cursor-pointer"><Upload className="h-4 w-4" /> Choose file<input type="file" accept=".csv,text/csv" className="sr-only" onChange={async (e) => { const f = e.target.files?.[0]; if (f) setText(await f.text()); }} /></label>
        </div>
        <textarea aria-label="CSV content" className="input h-32 py-2 font-mono text-[12px]" value={text} onChange={(e) => setText(e.target.value)} />
        <p className="text-[12.5px] text-ink-soft">Every row is validated first. If any row fails, nothing is imported. Re-importing the same file updates existing records instead of duplicating them.</p>
        <div className="flex gap-2"><button className="btn-secondary" onClick={() => run(true)}>Validate only</button><button className="btn-primary" onClick={() => run(false)}>Import</button></div>
        {res && (
          <div className="rounded border border-surface-line px-3 py-2 text-[13px]">
            <div>{res.totalRows} rows · {res.valid} valid{res.dryRun ? " · validation only" : ` · ${res.imported} imported`}</div>
            {res.errors.map((e) => <div key={e.row} className="text-bad-600">Row {e.row}: {e.errors.join("; ")}</div>)}
          </div>
        )}
      </div>
    </Section>
  );
}

function AsnImport() {
  const [text, setText] = useState(SAMPLE_ASN);
  const a = useAction((t: string) => api.postText<{ receipt: { number: string } }>("/integrations/edi/asn", t), { success: (r) => `ASN posted as ${r.data.receipt.number}`, invalidate: ["/purchase-orders", "/inventory", "/goods-receipts"] });
  return (
    <Section title="Import supplier ASN (EDI 856-style)">
      <div className="space-y-3 px-4 py-4">
        <p className="text-[12.5px] text-ink-soft">Segments: <code>BSN*asn*po</code>, one <code>LIN*line*sku*QTY*n[*REJ*n][*LOT*lot]</code> per item, <code>SE*count</code>. The ASN number becomes the delivery note, so the same ASN can't be received twice. Simplified format — not certified X12.</p>
        <textarea aria-label="ASN content" className="input h-28 py-2 font-mono text-[12px]" value={text} onChange={(e) => setText(e.target.value)} />
        <button className="btn-primary" disabled={a.isPending} onClick={() => a.mutate(text)}>Post ASN as goods receipt</button>
      </div>
    </Section>
  );
}

function Jobs() {
  const { can } = useAuth();
  const q = useQuery({ queryKey: ["/ops/jobs"], queryFn: () => api.page<{ id: string; name: string; status: string; attempts: number; lastError: string | null; updatedAt: string }>("/ops/jobs?pageSize=10") });
  const retry = useAction((id: string) => api.post(`/ops/jobs/${id}/retry`), { success: "Job re-queued", invalidate: ["/ops"] });
  return (
    <Section title="Supplier transmissions (background jobs)">
      <table className="w-full text-[13px]">
        <thead><tr><th className="th">Job</th><th className="th">Status</th><th className="th text-right">Attempts</th><th className="th">Last error</th><th className="th">Updated</th><th className="th" /></tr></thead>
        <tbody>{q.data?.data.map((j) => (
          <tr key={j.id}><td className="td">{j.name}</td><td className="td"><StatusBadge status={j.status} /></td><td className="td num text-right">{j.attempts}</td><td className="td max-w-[28ch] truncate text-bad-600">{j.lastError ?? ""}</td><td className="td">{dateTime(j.updatedAt)}</td><td className="td">{can("ops:manage") && j.status === "FAILED" && <button className="btn-secondary btn-sm" onClick={() => retry.mutate(j.id)}>Retry</button>}</td></tr>
        ))}</tbody>
      </table>
      {!q.data?.data.length && <p className="px-4 py-4 text-ink-soft">No transmissions yet. Sending an approved PO queues one.</p>}
    </Section>
  );
}

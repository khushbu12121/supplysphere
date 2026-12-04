"use client";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Download, XCircle } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { DataTable } from "@/components/DataTable";
import { Modal, useToast } from "@/components/overlay";
import { Field, PageHeader, Spinner, StatusBadge, Tabs } from "@/components/ui";
import { api } from "@/lib/api";
import { downloadCsv } from "@/lib/download";
import { useAuth } from "@/lib/auth";
import { dateTime, humanize, money, qty } from "@/lib/format";
import { useAction, useList } from "@/lib/hooks";

type Tab = "balances" | "lots" | "ledger" | "reconcile";
interface Bal { id: string; itemId: string; warehouseId: string; onHand: number; reserved: number; available: number; value: number; belowReorder: boolean; item: { sku: string; name: string; type: string; unitCode: string; reorderPoint: number }; warehouse: { code: string } }
interface Lot { id: string; lotNumber: string; status: string; qtyRemaining: number; qtyInitial: number; sourceType: string; receivedAt: string; ageDays: number; item: { sku: string; unitCode: string } }
interface Led { id: string; type: string; qty: number; balanceAfter: number; refType: string; refId: string; reason: string | null; createdAt: string; item: { sku: string; unitCode: string }; warehouse: string }
interface Recon { allOk: boolean; balances: number; checkedAt: string; rows: { sku: string; warehouse: string; onHand: number; ledgerSum: number; lotSum: number; ledgerDrift: number; lotDrift: number; ok: boolean }[] }

function Inventory() {
  const sp = useSearchParams();
  const { can } = useAuth();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>((sp.get("tab") as Tab) ?? "balances");
  const [type, setType] = useState("");
  const [belowReorder, setBelowReorder] = useState(sp.get("belowReorder") === "true");
  const [adjust, setAdjust] = useState<Bal | null>(null);
  const bal = useList<Bal>("/inventory/balances", { type, belowReorder: belowReorder ? "true" : undefined }, { q: sp.get("q") ?? "" });
  const lots = useList<Lot>("/inventory/lots", {}, { q: sp.get("tab") === "lots" ? sp.get("q") ?? "" : "" });
  const ledger = useList<Led>("/inventory/ledger");
  const recon = useQuery({ queryKey: ["/inventory/reconcile"], queryFn: () => api.get<Recon>("/inventory/reconcile"), enabled: tab === "reconcile" });

  return (
    <>
      <PageHeader
        title="Inventory & stock ledger"
        description="Balances are derived from an append-only ledger. Available = on hand − reserved for work orders and dispatches."
        actions={<button className="btn-secondary" onClick={() => downloadCsv(tab === "ledger" ? "ledger" : "stock", toast.error)}><Download className="h-4 w-4" /> Export CSV</button>}
      />
      <Tabs value={tab} onChange={setTab} tabs={[{ id: "balances", label: "Balances" }, { id: "lots", label: "Lots" }, { id: "ledger", label: "Ledger" }, { id: "reconcile", label: "Reconciliation" }]} />

      {tab === "balances" && (
        <DataTable
          {...bal.tableProps}
          sort={undefined}
          rowKey={(r) => r.id}
          search={{ ...bal.tableProps.search, placeholder: "SKU or name" }}
          toolbar={
            <>
              <select aria-label="Item type" className="input h-9 w-40" value={type} onChange={(e) => setType(e.target.value)}>
                <option value="">All types</option><option value="RAW">Raw material</option><option value="SEMI_FINISHED">Semi-finished</option><option value="FINISHED">Finished goods</option>
              </select>
              <label className="flex items-center gap-1.5 text-[13px] text-ink-soft"><input type="checkbox" checked={belowReorder} onChange={(e) => setBelowReorder(e.target.checked)} /> Below reorder point</label>
            </>
          }
          columns={[
            { key: "sku", header: "Item", render: (r) => <><div className="font-medium">{r.item.sku}</div><div className="text-[12px] text-ink-faint">{r.item.name}</div></> },
            { key: "wh", header: "Warehouse", render: (r) => r.warehouse.code },
            { key: "type", header: "Type", render: (r) => humanize(r.item.type) },
            { key: "onHand", header: "On hand", align: "right", render: (r) => qty(r.onHand, r.item.unitCode) },
            { key: "reserved", header: "Reserved", align: "right", render: (r) => qty(r.reserved) },
            { key: "available", header: "Available", align: "right", render: (r) => <span className={r.belowReorder ? "font-medium text-bad-600" : "font-medium"}>{qty(r.available)}</span> },
            { key: "rop", header: "Reorder at", align: "right", render: (r) => qty(r.item.reorderPoint) },
            { key: "value", header: "Value", align: "right", render: (r) => money(r.value) },
            ...(can("inventory:adjust") ? [{ key: "adj", header: "", render: (r: Bal) => <button className="btn-ghost btn-sm" onClick={() => setAdjust(r)}>Adjust</button> }] : []),
          ]}
        />
      )}

      {tab === "lots" && (
        <DataTable
          {...lots.tableProps}
          sort={undefined}
          rowKey={(r) => r.id}
          search={{ ...lots.tableProps.search, placeholder: "Lot number" }}
          columns={[
            { key: "lot", header: "Lot", render: (r) => <span className="font-medium">{r.lotNumber}</span> },
            { key: "sku", header: "Item", render: (r) => r.item?.sku },
            { key: "status", header: "Status", render: (r) => <StatusBadge status={r.status} /> },
            { key: "src", header: "Source", render: (r) => humanize(r.sourceType) },
            { key: "rem", header: "Remaining", align: "right", render: (r) => qty(r.qtyRemaining, r.item?.unitCode) },
            { key: "init", header: "Initial", align: "right", render: (r) => qty(r.qtyInitial) },
            { key: "age", header: "Age", align: "right", render: (r) => <span className={r.ageDays > 90 ? "text-warn-600" : ""}>{r.ageDays} d</span> },
          ]}
        />
      )}

      {tab === "ledger" && (
        <DataTable
          {...ledger.tableProps}
          search={undefined}
          sort={undefined}
          dense
          rowKey={(r) => r.id}
          columns={[
            { key: "at", header: "When", render: (r) => dateTime(r.createdAt) },
            { key: "sku", header: "Item", render: (r) => <span className="font-medium">{r.item?.sku}</span> },
            { key: "wh", header: "Warehouse", render: (r) => r.warehouse },
            { key: "type", header: "Movement", render: (r) => humanize(r.type) },
            { key: "qty", header: "Qty", align: "right", render: (r) => <span className={r.qty < 0 ? "text-bad-600" : "text-ok-700"}>{r.qty > 0 ? "+" : ""}{qty(r.qty)}</span> },
            { key: "bal", header: "Balance after", align: "right", render: (r) => qty(r.balanceAfter, r.item?.unitCode) },
            { key: "ref", header: "Reference", render: (r) => <span className="text-[12.5px] text-ink-soft">{r.refType}{r.reason ? ` — ${r.reason}` : ""}</span> },
          ]}
        />
      )}

      {tab === "reconcile" && (recon.isLoading ? <Spinner /> : recon.data && (
        <div className="panel">
          <div className={`flex items-center gap-2 border-b border-surface-line px-4 py-3 ${recon.data.allOk ? "text-ok-700" : "text-bad-700"}`}>
            {recon.data.allOk ? <CheckCircle2 className="h-5 w-5" /> : <XCircle className="h-5 w-5" />}
            <span className="font-medium">{recon.data.allOk ? `All ${recon.data.balances} balances match their ledger and lots` : `${recon.data.rows.filter((r) => !r.ok).length} balance(s) out of balance — see Operations for the runbook`}</span>
            <button className="btn-secondary btn-sm ml-auto" onClick={() => recon.refetch()}>Re-check</button>
          </div>
          <table className="w-full text-[13px]">
            <thead><tr><th className="th">Item</th><th className="th">Warehouse</th><th className="th text-right">Balance</th><th className="th text-right">Σ ledger</th><th className="th text-right">Σ lots</th><th className="th">Result</th></tr></thead>
            <tbody>
              {recon.data.rows.map((r) => (
                <tr key={r.sku + r.warehouse} className={r.ok ? "" : "bg-bad-50"}>
                  <td className="td font-medium">{r.sku}</td><td className="td">{r.warehouse}</td>
                  <td className="td num text-right">{qty(r.onHand)}</td><td className="td num text-right">{qty(r.ledgerSum)}</td><td className="td num text-right">{qty(r.lotSum)}</td>
                  <td className="td">{r.ok ? <StatusBadge status="OK" label="Matches" /> : <StatusBadge status="HIGH" label={`Drift ${r.ledgerDrift}`} />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}

      <Modal open={!!adjust} onClose={() => setAdjust(null)} title={`Adjust ${adjust?.item.sku ?? ""}`}>
        {adjust && <AdjustForm b={adjust} onDone={() => setAdjust(null)} />}
      </Modal>
    </>
  );
}

function AdjustForm({ b, onDone }: { b: Bal; onDone: () => void }) {
  const [delta, setDelta] = useState("");
  const [reason, setReason] = useState("CYCLE_COUNT");
  const [note, setNote] = useState("");
  const [err, setErr] = useState<Record<string, string>>({});
  const a = useAction((v: object) => api.post<{ reference: string }>("/inventory/adjustments", v), { success: (r) => `Adjustment ${r.reference} posted`, invalidate: ["/inventory", "/dashboard"], onSuccess: onDone });
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const d = Number(delta);
        const errs: Record<string, string> = {};
        if (!delta || Number.isNaN(d) || d === 0) errs.delta = "Enter a non-zero change, e.g. -4 or 10";
        else if (d < 0 && -d > b.available) errs.delta = `Only ${b.available} ${b.item.unitCode} is unreserved`;
        if (note.trim().length < 5) errs.note = "Explain the adjustment (at least 5 characters)";
        setErr(errs);
        if (!Object.keys(errs).length) a.mutate({ itemId: b.itemId, warehouseId: b.warehouseId, qtyDelta: d, reasonCode: reason, note: note.trim() });
      }}
      className="space-y-3"
    >
      <p className="text-[13px] text-ink-soft">On hand {qty(b.onHand, b.item.unitCode)} in {b.warehouse.code}; {qty(b.reserved)} reserved. Changes over 100 units need an administrator.</p>
      <Field label="Quantity change (+ / −)" error={err.delta}><input className="input num" inputMode="decimal" value={delta} onChange={(e) => setDelta(e.target.value)} /></Field>
      <Field label="Reason">
        <select className="input" value={reason} onChange={(e) => setReason(e.target.value)}>
          {["CYCLE_COUNT", "DAMAGE", "EXPIRY", "FOUND", "CORRECTION"].map((r) => <option key={r} value={r}>{humanize(r)}</option>)}
        </select>
      </Field>
      <Field label="Explanation" error={err.note}><input className="input" value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      <div className="flex justify-end"><button className="btn-primary" disabled={a.isPending}>Post adjustment</button></div>
    </form>
  );
}

export default function Page() {
  return <Suspense><Inventory /></Suspense>;
}

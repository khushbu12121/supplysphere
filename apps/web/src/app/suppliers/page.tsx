"use client";
import { useState } from "react";
import { DataTable } from "@/components/DataTable";
import { Modal } from "@/components/overlay";
import { PageHeader, StatusBadge } from "@/components/ui";
import { SupplierForm } from "@/components/SupplierForm";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { money, pct } from "@/lib/format";
import { useAction, useList } from "@/lib/hooks";

interface Supplier {
  id: string; code: string; name: string; email: string; status: string; leadTimeDays: number; paymentTerms: string; apiEndpoint: string | null;
  performance: { orders: number; onTimePct: number | null; rejectPct: number; avgDelayDays: number; spend: number } | null;
}

export default function SuppliersPage() {
  const { can } = useAuth();
  const [status, setStatus] = useState("");
  const [creating, setCreating] = useState(false);
  const list = useList<Supplier>("/suppliers", { status }, { sort: "name", order: "asc" });
  const setSupplierStatus = useAction(({ id, status }: { id: string; status: string }) => api.patch(`/suppliers/${id}`, { status }), { success: "Supplier status updated", invalidate: ["/suppliers"] });

  return (
    <>
      <PageHeader
        title="Suppliers"
        description="Approved vendors with delivery and quality performance from actual goods receipts."
        actions={can("supplier:write") && <button className="btn-primary" onClick={() => setCreating(true)}>Add supplier</button>}
      />
      <DataTable
        {...list.tableProps}
        rowKey={(r) => r.id}
        toolbar={
          <select aria-label="Filter by status" className="input h-9 w-40" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All statuses</option>
            <option value="ACTIVE">Active</option>
            <option value="ON_HOLD">On hold</option>
            <option value="BLOCKED">Blocked</option>
          </select>
        }
        empty={{ title: "No suppliers match", hint: "Clear the search or status filter." }}
        columns={[
          { key: "code", header: "Code", sortable: true, render: (r) => <span className="font-medium">{r.code}</span> },
          { key: "name", header: "Name", sortable: true, render: (r) => <><div>{r.name}</div><div className="text-[12px] text-ink-faint">{r.email}{r.apiEndpoint && " · API linked (sandbox)"}</div></> },
          { key: "status", header: "Status", render: (r) => <StatusBadge status={r.status} /> },
          { key: "leadTimeDays", header: "Lead time", align: "right", sortable: true, render: (r) => `${r.leadTimeDays} d` },
          { key: "otd", header: "On time", align: "right", render: (r) => <span className={(r.performance?.onTimePct ?? 100) < 70 ? "text-bad-600" : ""}>{pct(r.performance?.onTimePct)}</span> },
          { key: "rej", header: "Rejects", align: "right", render: (r) => <span className={(r.performance?.rejectPct ?? 0) > 3 ? "text-bad-600" : ""}>{pct(r.performance?.rejectPct)}</span> },
          { key: "spend", header: "Spend", align: "right", render: (r) => money(r.performance?.spend ?? 0) },
          ...(can("supplier:write")
            ? [{
                key: "act", header: "", render: (r: Supplier) => (
                  <select aria-label={`Change status of ${r.code}`} className="input h-7 w-28 text-[12.5px]" value={r.status} onChange={(e) => setSupplierStatus.mutate({ id: r.id, status: e.target.value })}>
                    <option value="ACTIVE">Active</option><option value="ON_HOLD">On hold</option><option value="BLOCKED">Blocked</option>
                  </select>
                ),
              }]
            : []),
        ]}
      />
      <Modal open={creating} onClose={() => setCreating(false)} title="Add supplier">
        <SupplierForm onDone={() => setCreating(false)} />
      </Modal>
    </>
  );
}

"use client";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { DataTable } from "@/components/DataTable";
import { Modal } from "@/components/overlay";
import { PoForm } from "@/components/PoForm";
import { PageHeader, StatusBadge } from "@/components/ui";
import { useAuth } from "@/lib/auth";
import { date, money } from "@/lib/format";
import { useList } from "@/lib/hooks";

interface Po { id: string; number: string; status: string; expectedDate: string; promisedDate: string | null; totalAmount: number; supplier: { code: string; name: string }; _count: { lines: number; receipts: number } }

const FILTERS = [
  ["", "All"],
  ["PENDING_APPROVAL", "Awaiting approval"],
  ["APPROVED,SENT,ACKNOWLEDGED,PARTIALLY_RECEIVED", "Open"],
  ["RECEIVED,CLOSED", "Received"],
  ["DRAFT", "Drafts"],
] as const;

function PurchaseOrders() {
  const { can, user } = useAuth();
  const router = useRouter();
  const sp = useSearchParams();
  const [status, setStatus] = useState(sp.get("status") ?? "");
  const [creating, setCreating] = useState(false);
  const list = useList<Po>("/purchase-orders", { status });
  const supplier = user!.role === "SUPPLIER";

  return (
    <>
      <PageHeader
        title={supplier ? "Your purchase orders" : "Purchase orders"}
        description={supplier ? "Orders issued to you. Open one to acknowledge it and confirm a delivery date." : "Raise, approve and track orders to suppliers. Approvals respect each approver's limit."}
        actions={can("po:write") && <button className="btn-primary" onClick={() => setCreating(true)}>New purchase order</button>}
      />
      <DataTable
        {...list.tableProps}
        rowKey={(r) => r.id}
        onRowClick={(r) => router.push(`/purchase-orders/${r.id}`)}
        toolbar={
          !supplier && (
            <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by status">
              {FILTERS.map(([v, l]) => (
                <button key={l} className={status === v ? "btn-secondary btn-sm border-graphite-500" : "btn-ghost btn-sm"} aria-pressed={status === v} onClick={() => { setStatus(v); list.setPage(1); }}>
                  {l}
                </button>
              ))}
            </div>
          )
        }
        empty={{ title: "No purchase orders here", hint: status ? "Try a different status filter." : "Create the first purchase order to start procurement." }}
        columns={[
          { key: "number", header: "PO", sortable: true, render: (r) => <span className="font-medium">{r.number}</span> },
          { key: "supplier", header: "Supplier", render: (r) => r.supplier.name },
          { key: "status", header: "Status", sortable: true, render: (r) => <StatusBadge status={r.status} /> },
          { key: "expectedDate", header: "Expected", sortable: true, render: (r) => <span className={new Date(r.expectedDate) < new Date() && ["SENT", "ACKNOWLEDGED", "PARTIALLY_RECEIVED"].includes(r.status) ? "font-medium text-bad-600" : ""}>{date(r.expectedDate)}</span> },
          { key: "promised", header: "Promised", render: (r) => date(r.promisedDate) },
          { key: "lines", header: "Lines", align: "right", render: (r) => r._count.lines },
          { key: "totalAmount", header: "Total", align: "right", sortable: true, render: (r) => money(r.totalAmount) },
        ]}
      />
      <Modal open={creating} onClose={() => setCreating(false)} title="New purchase order" wide>
        <PoForm onDone={() => setCreating(false)} />
      </Modal>
    </>
  );
}

export default function Page() {
  return <Suspense><PurchaseOrders /></Suspense>;
}

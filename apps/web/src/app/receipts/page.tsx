"use client";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { DataTable } from "@/components/DataTable";
import { PageHeader, Section, StatusBadge } from "@/components/ui";
import { api } from "@/lib/api";
import { date, dateTime, qty } from "@/lib/format";
import { useList } from "@/lib/hooks";

interface Grn { id: string; number: string; deliveryNote: string; receivedAt: string; po: { id: string; number: string; supplier: { name: string } }; lines: { qtyReceived: number; qtyRejected: number; lotNumber: string }[] }
interface Po { id: string; number: string; status: string; expectedDate: string; supplier: { name: string } }

export default function ReceiptsPage() {
  const list = useList<Grn>("/goods-receipts");
  const due = useQuery({ queryKey: ["/purchase-orders", "due"], queryFn: () => api.page<Po>("/purchase-orders?status=SENT,ACKNOWLEDGED,PARTIALLY_RECEIVED&sort=expectedDate&order=asc&pageSize=10") });
  return (
    <>
      <PageHeader title="Goods receipt" description="Book deliveries against purchase orders. Each supplier delivery note can be received once; accepted quantities enter stock as new lots." />
      <Section title="Expected deliveries" className="mb-4">
        {due.data?.data.length ? (
          <ul className="divide-y divide-surface-line">
            {due.data.data.map((p) => (
              <li key={p.id}>
                <Link href={`/purchase-orders/${p.id}`} className="flex flex-wrap items-center gap-3 px-4 py-2 hover:bg-surface-sunken">
                  <span className="w-28 font-medium">{p.number}</span>
                  <span className="min-w-0 flex-1 truncate">{p.supplier.name}</span>
                  <StatusBadge status={p.status} />
                  <span className={`num w-32 text-right ${new Date(p.expectedDate) < new Date() ? "font-medium text-bad-600" : "text-ink-soft"}`}>{date(p.expectedDate)}</span>
                </Link>
              </li>
            ))}
          </ul>
        ) : <p className="px-4 py-4 text-ink-soft">No deliveries expected.</p>}
      </Section>
      <DataTable
        {...list.tableProps}
        rowKey={(r) => r.id}
        search={{ ...list.tableProps.search, placeholder: "GRN or delivery note" }}
        empty={{ title: "No goods receipts yet", hint: "Open an expected delivery above and choose Receive goods." }}
        columns={[
          { key: "number", header: "GRN", render: (r) => <span className="font-medium">{r.number}</span> },
          { key: "po", header: "PO", render: (r) => <Link className="underline decoration-surface-line underline-offset-2" href={`/purchase-orders/${r.po.id}`}>{r.po.number}</Link> },
          { key: "sup", header: "Supplier", render: (r) => r.po.supplier.name },
          { key: "dn", header: "Delivery note", render: (r) => r.deliveryNote },
          { key: "at", header: "Received", render: (r) => dateTime(r.receivedAt) },
          { key: "lots", header: "Lots", render: (r) => <span className="text-[12.5px] text-ink-soft">{r.lines.map((l) => l.lotNumber).join(", ")}</span> },
          { key: "acc", header: "Accepted", align: "right", render: (r) => qty(r.lines.reduce((s, l) => s + l.qtyReceived, 0)) },
          { key: "rej", header: "Rejected", align: "right", render: (r) => { const v = r.lines.reduce((s, l) => s + l.qtyRejected, 0); return <span className={v ? "text-bad-600" : ""}>{qty(v)}</span>; } },
        ]}
      />
    </>
  );
}

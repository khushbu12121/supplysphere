"use client";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Kpi, PageHeader, Section, Spinner, ErrorState, StatusBadge, EmptyState } from "@/components/ui";
import { FlowBoard } from "@/components/FlowBoard";
import { api } from "@/lib/api";
import { ROLE_LABEL, useAuth } from "@/lib/auth";
import { date, money, qty } from "@/lib/format";

interface Dash {
  role: string;
  kpis: Record<string, number | null>;
  charts?: { stockFlow: { date: string; inbound: number; outbound: number }[]; workOrdersByStatus: { status: string; count: number }[] };
  lists?: { qcQueue: { id: string; batchNumber: string; status: string; qty: number; workOrder: string; producedAt: string }[]; belowReorder: { sku: string; name: string; available: number; reorderPoint: number; unit: string }[]; pendingApprovals: { id: string; number: string; totalAmount: number; supplier: { name: string } }[] };
  upcoming?: { id: string; number: string; status: string; expectedDate: string; totalAmount: number }[];
}

export default function Dashboard() {
  const { user, can } = useAuth();
  const q = useQuery({ queryKey: ["/dashboard"], queryFn: () => api.get<Dash>("/dashboard") });
  if (q.isLoading) return <Spinner />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  const d = q.data!;
  const k = d.kpis;
  const first = user!.name.split(" ")[0];

  if (d.role === "SUPPLIER") {
    return (
      <>
        <PageHeader title={`Welcome, ${first}`} description="Purchase orders issued to your company. Acknowledge new orders and confirm a delivery date." />
        <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Kpi label="Open orders" value={k.openOrders} />
          <Kpi label="Awaiting your acknowledgement" value={k.awaitingAck} tone={k.awaitingAck ? "attention" : "neutral"} />
          <Kpi label="Past expected date" value={k.overdue} tone={k.overdue ? "bad" : "neutral"} />
          <Kpi label="Open order value" value={money(k.openValue)} />
        </div>
        <Section title="Upcoming deliveries" actions={<Link className="btn-secondary btn-sm" href="/purchase-orders">All orders</Link>}>
          {d.upcoming?.length ? (
            <ul className="divide-y divide-surface-line">
              {d.upcoming.map((p) => (
                <li key={p.id}>
                  <Link href={`/purchase-orders/${p.id}`} className="flex items-center justify-between gap-3 px-4 py-2.5 hover:bg-surface-sunken">
                    <span className="font-medium">{p.number}</span>
                    <StatusBadge status={p.status} />
                    <span className="num ml-auto text-ink-soft">due {date(p.expectedDate)}</span>
                    <span className="num w-28 text-right">{money(p.totalAmount)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState title="No open orders" hint="New purchase orders appear here as soon as they are sent to you." />
          )}
        </Section>
      </>
    );
  }

  return (
    <>
      <PageHeader title={`Good ${new Date().getHours() < 12 ? "morning" : new Date().getHours() < 17 ? "afternoon" : "evening"}, ${first}`} description={`${ROLE_LABEL[user!.role]} view of today's material flow.`} />
      <FlowBoard k={k} />

      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Inventory value" value={money(k.inventoryValue)} />
        <Kpi label="SKUs below reorder point" value={k.skusBelowReorder} tone={k.skusBelowReorder ? "attention" : "neutral"} href="/inventory?belowReorder=true" />
        <Kpi label="Open PO value" value={money(k.openPoValue)} hint={`${k.openPurchaseOrders} orders`} />
        <Kpi label="Overdue supplier deliveries" value={k.overduePurchaseOrders} tone={k.overduePurchaseOrders ? "bad" : "neutral"} href="/operations" />
        <Kpi label="Production yield" value={k.yieldPct === null ? "—" : `${k.yieldPct}%`} hint="good ÷ (good + scrap)" />
        <Kpi label="Failed work orders" value={k.failedWorkOrders} tone={k.failedWorkOrders ? "bad" : "neutral"} href="/work-orders?status=FAILED" />
      </div>

      <div className="grid gap-4 xl:grid-cols-[1.6fr_1fr]">
        <Section title="Stock movements, last 14 days">
          <div className="h-64 px-2 py-3">
            <ResponsiveContainer>
              <BarChart data={d.charts!.stockFlow} margin={{ left: 0, right: 8 }}>
                <CartesianGrid vertical={false} stroke="#D9DDD8" />
                <XAxis dataKey="date" tick={{ fontSize: 11, fill: "#7A858C" }} tickLine={false} axisLine={false} />
                <YAxis tick={{ fontSize: 11, fill: "#7A858C" }} tickLine={false} axisLine={false} width={48} />
                <Tooltip cursor={{ fill: "#ECEEEA" }} contentStyle={{ borderRadius: 6, border: "1px solid #D9DDD8", fontSize: 12 }} />
                <Bar dataKey="inbound" name="Received & produced" fill="#33495A" radius={[2, 2, 0, 0]} />
                <Bar dataKey="outbound" name="Issued, shipped & scrapped" fill="#E8A317" radius={[2, 2, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Section>
        <div className="grid gap-4">
          {can("quality:inspect") && (
            <Section title="Batches waiting for quality" actions={<Link href="/quality" className="btn-ghost btn-sm">Open queue</Link>}>
              {d.lists?.qcQueue.length ? (
                <ul className="divide-y divide-surface-line">
                  {d.lists.qcQueue.map((b) => (
                    <li key={b.id} className="flex items-center gap-3 px-4 py-2">
                      <span className="font-medium">{b.batchNumber}</span>
                      <span className="text-ink-soft">{b.workOrder}</span>
                      <span className="ml-auto"><StatusBadge status={b.status} /></span>
                      <span className="num w-14 text-right">{qty(b.qty)}</span>
                    </li>
                  ))}
                </ul>
              ) : <EmptyState title="Queue is empty" hint="New batches appear here when production records output." />}
            </Section>
          )}
          {can("po:approve") && !!d.lists?.pendingApprovals.length && (
            <Section title="Waiting for approval" actions={<Link href="/purchase-orders?status=PENDING_APPROVAL" className="btn-ghost btn-sm">Review</Link>}>
              <ul className="divide-y divide-surface-line">
                {d.lists.pendingApprovals.map((p) => (
                  <li key={p.id}>
                    <Link href={`/purchase-orders/${p.id}`} className="flex items-center gap-3 px-4 py-2 hover:bg-surface-sunken">
                      <span className="font-medium">{p.number}</span>
                      <span className="truncate text-ink-soft">{p.supplier.name}</span>
                      <span className="num ml-auto">{money(p.totalAmount)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </Section>
          )}
          {user!.role !== "QUALITY_INSPECTOR" && <Section title="Below reorder point" actions={can("planning:run") && <Link href="/planning" className="btn-ghost btn-sm">Plan</Link>}>
            {d.lists?.belowReorder.length ? (
              <ul className="divide-y divide-surface-line">
                {d.lists.belowReorder.map((r) => (
                  <li key={r.sku} className="flex items-center gap-3 px-4 py-2">
                    <span className="min-w-0">
                      <span className="block font-medium">{r.sku}</span>
                      <span className="block truncate text-[12.5px] text-ink-soft">{r.name}</span>
                    </span>
                    <span className="num ml-auto text-right text-[13px]">
                      <span className="text-bad-600">{qty(r.available, r.unit)}</span>
                      <span className="block text-ink-faint">reorder at {qty(r.reorderPoint)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState title="All materials above reorder point" />
            )}
          </Section>}
        </div>
      </div>
    </>
  );
}

"use client";
import { useQuery } from "@tanstack/react-query";
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { ErrorState, Kpi, PageHeader, Section, Spinner, StatusBadge } from "@/components/ui";
import { api } from "@/lib/api";
import { money, pct, qty } from "@/lib/format";

const tick = { fontSize: 11, fill: "#7A858C" };
const tip = { borderRadius: 6, border: "1px solid #D9DDD8", fontSize: 12 };

function useA<T>(ep: string) {
  return useQuery({ queryKey: ["/analytics", ep], queryFn: () => api.get<T>(`/analytics/${ep}`) });
}

export default function ReportsPage() {
  const sup = useA<{ suppliers: { supplier_name: string; orders: number; on_time_pct: number | null; fill_rate_pct: number; reject_rate_pct: number; avg_delay_days: number; score: number; grade: string; spend: number }[]; method: string }>("supplier-performance");
  const aging = useA<{ total_value: number; buckets: { bucket: string; qty: number; value: number; value_pct: number | null }[]; slow_moving: { sku: string; qty: number; age_days: number; value: number }[] }>("inventory-aging");
  const yld = useA<{ yield_pct: number | null; first_pass_yield_pct: number | null; rejected_batches: number; batches: number; products: { sku: string; yield_pct: number | null; good: number; scrap: number }[] }>("production-yield");
  const ful = useA<{ orders: number; on_time_ship_pct: number | null; otif_pct: number | null; avg_cycle_time_days: number | null; backlog_orders: number; overdue_orders: number }>("order-fulfilment");
  const dt = useA<{ total_downtime_hours: number; work_centers: { work_center: string; availability_pct: number | null; downtime_hours: number; mttr_hours: number | null; events: number }[]; pareto: { category: string; hours: number; pct: number | null; cumulative_pct: number | null }[] }>("downtime");

  return (
    <>
      <PageHeader title="Reports" description="Operations analytics computed by the planning service over the last 30–90 days of transactions." />
      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Production yield" value={pct(yld.data?.yield_pct)} />
        <Kpi label="First-pass quality" value={pct(yld.data?.first_pass_yield_pct)} />
        <Kpi label="On-time shipments" value={pct(ful.data?.on_time_ship_pct)} />
        <Kpi label="Avg order cycle" value={ful.data?.avg_cycle_time_days == null ? "—" : `${ful.data.avg_cycle_time_days} d`} />
        <Kpi label="Inventory value" value={money(aging.data?.total_value)} />
        <Kpi label="Downtime (30 d)" value={dt.data ? `${dt.data.total_downtime_hours} h` : "—"} tone={(dt.data?.total_downtime_hours ?? 0) > 24 ? "attention" : "neutral"} />
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <Section title="Supplier scorecard" className="xl:col-span-2">
          {sup.isLoading ? <Spinner /> : sup.error ? <ErrorState error={sup.error} onRetry={() => sup.refetch()} /> : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-[13.5px]">
                  <thead><tr><th className="th">Supplier</th><th className="th">Grade</th><th className="th text-right">Score</th><th className="th text-right">On time</th><th className="th text-right">Fill rate</th><th className="th text-right">Rejects</th><th className="th text-right">Avg delay</th><th className="th text-right">Spend</th></tr></thead>
                  <tbody>{sup.data!.suppliers.map((s) => (
                    <tr key={s.supplier_name}>
                      <td className="td font-medium">{s.supplier_name}</td>
                      <td className="td"><StatusBadge status={s.grade === "A" ? "OK" : s.grade === "B" ? "LOW" : s.grade === "C" ? "MEDIUM" : "HIGH"} label={`Grade ${s.grade}`} /></td>
                      <td className="td text-right"><div className="ml-auto flex w-32 items-center gap-2"><div className="h-1.5 flex-1 rounded bg-surface-sunken"><div className="h-1.5 rounded bg-graphite-700" style={{ width: `${s.score}%` }} /></div><span className="num w-9">{s.score}</span></div></td>
                      <td className="td num text-right">{pct(s.on_time_pct)}</td><td className="td num text-right">{pct(s.fill_rate_pct)}</td>
                      <td className={`td num text-right ${s.reject_rate_pct > 3 ? "text-bad-600" : ""}`}>{pct(s.reject_rate_pct)}</td>
                      <td className="td num text-right">{s.avg_delay_days} d</td><td className="td num text-right">{money(s.spend)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              <p className="px-4 py-2 text-[12.5px] text-ink-soft">How the score works: {sup.data!.method.replace(/^score = /, "")}.</p>
            </>
          )}
        </Section>

        <Section title="Inventory aging by value">
          {aging.data ? (
            <div className="h-60 px-2 py-3">
              <ResponsiveContainer>
                <BarChart data={aging.data.buckets}>
                  <CartesianGrid vertical={false} stroke="#D9DDD8" />
                  <XAxis dataKey="bucket" tick={tick} tickLine={false} unit=" d" />
                  <YAxis tick={tick} tickLine={false} axisLine={false} width={64} tickFormatter={(v) => `₹${Math.round(v / 1000)}k`} />
                  <Tooltip contentStyle={tip} formatter={(v: number) => money(v)} />
                  <Bar dataKey="value" name="Stock value" radius={[2, 2, 0, 0]}>{aging.data.buckets.map((b, i) => <Cell key={b.bucket} fill={i === aging.data!.buckets.length - 1 ? "#E8A317" : "#33495A"} />)}</Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : <Spinner />}
          {!!aging.data?.slow_moving.length && <p className="px-4 pb-3 text-[12.5px] text-ink-soft">Slow-moving (&gt;90 d): {aging.data.slow_moving.slice(0, 5).map((s) => `${s.sku} ${qty(s.qty)} (${s.age_days} d)`).join(", ")}</p>}
        </Section>

        <Section title="Downtime by cause (Pareto)">
          {dt.data ? (
            <div className="h-60 px-2 py-3">
              <ResponsiveContainer>
                <BarChart data={dt.data.pareto} layout="vertical" margin={{ left: 40 }}>
                  <CartesianGrid horizontal={false} stroke="#D9DDD8" />
                  <XAxis type="number" tick={tick} unit=" h" />
                  <YAxis type="category" dataKey="category" tick={tick} width={120} tickFormatter={(v: string) => v.replace(/_/g, " ").toLowerCase()} />
                  <Tooltip contentStyle={tip} />
                  <Bar dataKey="hours" name="Hours lost" fill="#33495A" radius={[0, 2, 2, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : <Spinner />}
          {dt.data && <p className="px-4 pb-3 text-[12.5px] text-ink-soft">Availability: {dt.data.work_centers.map((w) => `${w.work_center} ${pct(w.availability_pct)} (MTTR ${w.mttr_hours ?? "—"} h)`).join(" · ")}</p>}
        </Section>

        <Section title="Yield by product">
          {yld.data ? (
            <table className="w-full text-[13.5px]">
              <thead><tr><th className="th">Product</th><th className="th text-right">Good</th><th className="th text-right">Scrap / rejected</th><th className="th text-right">Yield</th></tr></thead>
              <tbody>{yld.data.products.map((p) => <tr key={p.sku}><td className="td font-medium">{p.sku}</td><td className="td num text-right">{qty(p.good)}</td><td className="td num text-right">{qty(p.scrap)}</td><td className={`td num text-right font-medium ${(p.yield_pct ?? 100) < 90 ? "text-bad-600" : ""}`}>{pct(p.yield_pct)}</td></tr>)}</tbody>
            </table>
          ) : <Spinner />}
        </Section>

        <Section title="Order fulfilment">
          {ful.data ? (
            <dl className="grid grid-cols-2 gap-4 px-4 py-4 text-[13.5px]">
              {[["Orders (90 d)", ful.data.orders], ["OTIF", pct(ful.data.otif_pct)], ["Open backlog", ful.data.backlog_orders], ["Overdue", ful.data.overdue_orders]].map(([k, v]) => <div key={String(k)}><dt className="text-ink-faint">{k}</dt><dd className="num font-display text-[24px] font-semibold">{v}</dd></div>)}
            </dl>
          ) : <Spinner />}
        </Section>
      </div>
    </>
  );
}

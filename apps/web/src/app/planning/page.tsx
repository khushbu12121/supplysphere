"use client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { EmptyState, ErrorState, PageHeader, Section, Spinner, StatusBadge, Tabs } from "@/components/ui";
import { api } from "@/lib/api";
import { date, qty } from "@/lib/format";
import { useAction } from "@/lib/hooks";

type Tab = "mrp" | "shortages" | "reorder" | "capacity" | "forecast";
interface Mrp { planned_orders: { item_id: string; sku: string; action: string; qty: number; due_date: string; release_date: string; past_due: boolean; pegged_to: string[] }[]; summary: Record<string, number | string>; assumptions: string[] }
interface Shortages { shortages: { sku: string; open_requirement: number; available: number; on_order: number; shortage: number; uncovered_after_open_pos: number; earliest_need: string; severity: string; work_orders: string[]; suggested_po_qty: number }[]; counts: Record<string, number> }
interface Reorder { z: number; service_level: number; items: { sku: string; avg_daily_usage: number; lead_time_days: number; safety_stock: number; reorder_point: number; eoq: number; available: number; days_of_cover: number | null; reorder_now: boolean }[]; assumptions: string[] }
interface Capacity { work_centers: { code: string; capacity_hours: number; load_hours: number; utilization_pct: number | null; overloaded: boolean; late_orders: number; schedule: { order: string; hours: number; projected_finish: string; due_date: string; late: boolean }[] }[] }

export default function PlanningPage() {
  const [tab, setTab] = useState<Tab>("mrp");
  return (
    <>
      <PageHeader title="Planning" description="Calculated by the planning service from live stock, open orders and active BOMs. Results are recommendations — nothing is ordered until you raise it." />
      <Tabs value={tab} onChange={setTab} tabs={[{ id: "mrp", label: "MRP run" }, { id: "shortages", label: "Shortages" }, { id: "reorder", label: "Reorder points" }, { id: "capacity", label: "Capacity" }, { id: "forecast", label: "Demand forecast" }]} />
      {tab === "mrp" && <MrpTab />}
      {tab === "shortages" && <ShortagesTab />}
      {tab === "reorder" && <ReorderTab />}
      {tab === "capacity" && <CapacityTab />}
      {tab === "forecast" && <ForecastTab />}
    </>
  );
}

function MrpTab() {
  const [horizon, setHorizon] = useState("60");
  const run = useAction(() => api.post<Mrp>("/planning/mrp", { horizonDays: Number(horizon) || 60 }), { success: "MRP run complete" });
  const r = run.data;
  return (
    <div className="grid gap-4">
      <div className="panel flex flex-wrap items-end gap-3 px-4 py-3">
        <label className="block"><span className="label">Planning horizon (days)</span><input className="input num w-28" value={horizon} onChange={(e) => setHorizon(e.target.value)} inputMode="numeric" /></label>
        <button className="btn-primary" onClick={() => run.mutate(undefined)} disabled={run.isPending}>{run.isPending ? "Calculating…" : "Run MRP"}</button>
        <p className="text-[13px] text-ink-soft">Demand = open dispatch orders + unreserved planned work orders. Supply = stock + open POs + open work orders.</p>
      </div>
      {r && (
        <>
          <div className="flex flex-wrap gap-4 text-[13.5px]">
            <span><strong className="num">{r.summary.planned_orders}</strong> planned orders</span>
            <span><strong className="num">{r.summary.buy_orders}</strong> buy</span>
            <span><strong className="num">{r.summary.make_orders}</strong> make</span>
            <span className={Number(r.summary.past_due_orders) ? "text-bad-600" : ""}><strong className="num">{r.summary.past_due_orders}</strong> must be expedited</span>
          </div>
          <Section title="Planned orders">
            {r.planned_orders.length ? (
              <table className="w-full text-[13.5px]">
                <thead><tr><th className="th">Item</th><th className="th">Action</th><th className="th text-right">Qty</th><th className="th">Release by</th><th className="th">Needed</th><th className="th">Driven by</th></tr></thead>
                <tbody>
                  {r.planned_orders.map((p, i) => (
                    <tr key={i}>
                      <td className="td font-medium">{p.sku}</td><td className="td"><StatusBadge status={p.action} label={p.action === "BUY" ? "Buy" : "Make"} /></td>
                      <td className="td num text-right">{qty(p.qty)}</td>
                      <td className={`td ${p.past_due ? "font-medium text-bad-600" : ""}`}>{date(p.release_date)}{p.past_due && " · late"}</td>
                      <td className="td">{date(p.due_date)}</td>
                      <td className="td text-[12.5px] text-ink-soft">{p.pegged_to.join(", ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <EmptyState title="No orders needed" hint="Stock and open supply cover all demand in the horizon." />}
          </Section>
          <Section title="How this was calculated">
            <ul className="list-disc space-y-1 py-3 pl-9 pr-4 text-[13px] text-ink-soft">{r.assumptions.map((a) => <li key={a}>{a}</li>)}</ul>
          </Section>
        </>
      )}
    </div>
  );
}

function ShortagesTab() {
  const q = useQuery({ queryKey: ["/planning/shortages"], queryFn: () => api.get<Shortages>("/planning/shortages") });
  if (q.isLoading) return <Spinner label="Checking open work orders" />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  const d = q.data!;
  return (
    <Section title={`Material shortages for open work orders (${d.shortages.length})`}>
      {d.shortages.length ? (
        <div className="overflow-x-auto">
          <table className="w-full text-[13.5px]">
            <thead><tr><th className="th">Material</th><th className="th">Severity</th><th className="th text-right">Unreserved need</th><th className="th text-right">Available</th><th className="th text-right">On order</th><th className="th text-right">Uncovered</th><th className="th">First needed</th><th className="th">Work orders</th></tr></thead>
            <tbody>
              {d.shortages.map((s) => (
                <tr key={s.sku}>
                  <td className="td font-medium">{s.sku}</td><td className="td"><StatusBadge status={s.severity} /></td>
                  <td className="td num text-right">{qty(s.open_requirement)}</td><td className="td num text-right">{qty(s.available)}</td><td className="td num text-right">{qty(s.on_order)}</td>
                  <td className="td num text-right font-medium text-bad-600">{qty(s.uncovered_after_open_pos)}</td>
                  <td className="td">{date(s.earliest_need)}</td><td className="td text-[12.5px] text-ink-soft">{s.work_orders.join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <EmptyState title="No shortages" hint="Every open work order can be covered from available stock." />}
    </Section>
  );
}

function ReorderTab() {
  const [sl, setSl] = useState("0.95");
  const q = useQuery({ queryKey: ["/planning/reorder-points", sl], queryFn: () => api.get<Reorder>(`/planning/reorder-points?serviceLevel=${sl}`) });
  return (
    <Section title="Reorder points and order quantities" actions={
      <label className="flex items-center gap-2 text-[13px] text-ink-soft">Service level
        <select className="input h-8 w-24" value={sl} onChange={(e) => setSl(e.target.value)}>{["0.9", "0.95", "0.98", "0.99"].map((v) => <option key={v} value={v}>{Number(v) * 100}%</option>)}</select>
      </label>}>
      {q.isLoading ? <Spinner /> : q.error ? <ErrorState error={q.error} onRetry={() => q.refetch()} /> : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-[13.5px]">
              <thead><tr><th className="th">Material</th><th className="th text-right">Avg daily use</th><th className="th text-right">Lead time</th><th className="th text-right">Safety stock</th><th className="th text-right">Reorder point</th><th className="th text-right">EOQ</th><th className="th text-right">Available</th><th className="th text-right">Cover</th><th className="th" /></tr></thead>
              <tbody>
                {q.data!.items.map((i) => (
                  <tr key={i.sku}>
                    <td className="td font-medium">{i.sku}</td><td className="td num text-right">{qty(i.avg_daily_usage)}</td><td className="td num text-right">{i.lead_time_days} d</td>
                    <td className="td num text-right">{qty(i.safety_stock)}</td><td className="td num text-right font-medium">{qty(i.reorder_point)}</td><td className="td num text-right">{qty(i.eoq)}</td>
                    <td className="td num text-right">{qty(i.available)}</td><td className="td num text-right">{i.days_of_cover === null ? "—" : `${i.days_of_cover} d`}</td>
                    <td className="td">{i.reorder_now && <StatusBadge status="PENDING_APPROVAL" label="Reorder now" />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="px-4 py-2 text-[12.5px] text-ink-soft">{q.data!.assumptions.join(" ")}</p>
        </>
      )}
    </Section>
  );
}

function CapacityTab() {
  const q = useQuery({ queryKey: ["/planning/capacity"], queryFn: () => api.get<Capacity>("/planning/capacity?horizonDays=14") });
  if (q.isLoading) return <Spinner />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {q.data!.work_centers.map((w) => {
        const u = Math.min(150, w.utilization_pct ?? 0);
        return (
          <Section key={w.code} title={w.code} actions={w.overloaded ? <StatusBadge status="BACKLOG" label="Overloaded" /> : <StatusBadge status="OK" label="Within capacity" />}>
            <div className="px-4 py-3">
              <div className="mb-1 flex justify-between text-[13px]"><span>{qty(w.load_hours)} h load / {qty(w.capacity_hours)} h available (14 d)</span><span className="num font-medium">{w.utilization_pct ?? "—"}%</span></div>
              <div className="relative h-2.5 rounded bg-surface-sunken">
                <div className={`h-2.5 rounded ${w.overloaded ? "bg-bad-600" : u > 85 ? "bg-amber-500" : "bg-graphite-700"}`} style={{ width: `${Math.min(100, (u / 150) * 100)}%` }} />
                <div className="absolute top-[-3px] h-4 w-px bg-ink" style={{ left: `${(100 / 150) * 100}%` }} title="100% capacity" />
              </div>
            </div>
            {w.schedule.length > 0 && (
              <table className="w-full text-[13px]">
                <thead><tr><th className="th">Order</th><th className="th text-right">Hours</th><th className="th">Finishes</th><th className="th">Due</th></tr></thead>
                <tbody>{w.schedule.map((s) => <tr key={s.order}><td className="td">{s.order}</td><td className="td num text-right">{s.hours}</td><td className={`td ${s.late ? "font-medium text-bad-600" : ""}`}>{date(s.projected_finish)}</td><td className="td">{date(s.due_date)}</td></tr>)}</tbody>
              </table>
            )}
          </Section>
        );
      })}
    </div>
  );
}

function ForecastTab() {
  const items = useQuery({ queryKey: ["/master/items", "fg"], queryFn: () => api.page<{ id: string; sku: string }>("/master/items?pageSize=200&sort=sku&order=asc") });
  const [itemId, setItem] = useState("");
  const [method, setMethod] = useState("auto");
  const fc = useQuery({ queryKey: ["/planning/forecast", itemId, method], queryFn: () => api.get<{ method: string; backtest_mae: Record<string, number>; history: { period: string; qty: number }[]; forecast: { period: string; qty: number }[] }>(`/planning/forecast/${itemId}?periods=3&method=${method}`), enabled: !!itemId });
  const data = fc.data ? [...fc.data.history.map((h) => ({ period: h.period.slice(0, 7), actual: h.qty })), ...fc.data.forecast.map((f) => ({ period: f.period.slice(0, 7), forecast: f.qty }))] : [];
  return (
    <Section title="Monthly demand forecast" actions={
      <div className="flex gap-2">
        <select aria-label="Item" className="input h-8 w-52" value={itemId} onChange={(e) => setItem(e.target.value)}>
          <option value="">Choose an item…</option>
          {items.data?.data.map((i) => <option key={i.id} value={i.id}>{i.sku}</option>)}
        </select>
        <select aria-label="Method" className="input h-8 w-40" value={method} onChange={(e) => setMethod(e.target.value)}>
          <option value="auto">Best fit (auto)</option><option value="moving_average">Moving average</option><option value="exp_smoothing">Exp. smoothing</option><option value="linear_trend">Linear trend</option>
        </select>
      </div>}>
      {!itemId ? <EmptyState title="Choose an item to forecast" hint="Finished goods and key raw materials have 12 months of history." /> : fc.isLoading ? <Spinner /> : fc.error ? <ErrorState error={fc.error} /> : (
        <div className="px-2 py-3">
          <div className="h-72">
            <ResponsiveContainer>
              <LineChart data={data}>
                <CartesianGrid vertical={false} stroke="#D9DDD8" />
                <XAxis dataKey="period" tick={{ fontSize: 11, fill: "#7A858C" }} tickLine={false} />
                <YAxis tick={{ fontSize: 11, fill: "#7A858C" }} tickLine={false} axisLine={false} width={48} />
                <Tooltip contentStyle={{ borderRadius: 6, border: "1px solid #D9DDD8", fontSize: 12 }} />
                <Line dataKey="actual" name="Actual" stroke="#33495A" strokeWidth={2} dot={false} />
                <Line dataKey="forecast" name="Forecast" stroke="#E8A317" strokeWidth={2} strokeDasharray="5 4" />
              </LineChart>
            </ResponsiveContainer>
          </div>
          <p className="px-2 text-[12.5px] text-ink-soft">Method used: <strong>{fc.data!.method.replace("_", " ")}</strong>. Back-test error (MAE): {Object.entries(fc.data!.backtest_mae).map(([k, v]) => `${k.replace("_", " ")} ${v}`).join(", ")}.</p>
        </div>
      )}
    </Section>
  );
}

"use client";
import { useQuery } from "@tanstack/react-query";
import clsx from "clsx";
import { useState } from "react";
import { ErrorState, PageHeader, Section, Spinner, StatusBadge } from "@/components/ui";
import { api } from "@/lib/api";
import { date, dateTime, humanize } from "@/lib/format";

interface Incident { type: string; severity: string; count: number; evidence: Record<string, unknown>[]; runbook: string }
interface Queue { workCenters: { workCenter: { code: string; name: string }; openOrders: number; overdue: number; loadHours: number; capacityHoursPerDay: number; daysOfBacklog: number; status: string }[] }

const TITLE: Record<string, string> = {
  STOCK_MISMATCH: "Stock mismatch", FAILED_WORK_ORDER: "Failed work order", INCORRECT_BOM: "Incorrect BOM", SUPPLIER_DELAY: "Supplier delay",
  DUPLICATE_RECEIPT: "Duplicate goods receipt", PRODUCTION_BACKLOG: "Production queue backlog", FAILED_JOBS: "Failed supplier transmissions", STALE_RESERVATIONS: "Stale reservations",
};

const WHAT: Record<string, string> = {
  STOCK_MISMATCH: "Balance differs from the sum of its ledger entries or lots.",
  FAILED_WORK_ORDER: "Production stopped before the planned quantity was made.",
  INCORRECT_BOM: "An active BOM fails validation or its material cost is implausible.",
  SUPPLIER_DELAY: "Open purchase orders past their expected delivery date.",
  DUPLICATE_RECEIPT: "Repeat bookings of the same delivery note that were blocked.",
  PRODUCTION_BACKLOG: "Work centers with more than five days of queued work or several overdue orders.",
  FAILED_JOBS: "Supplier transmissions that exhausted their retries.",
  STALE_RESERVATIONS: "Work orders holding materials for over three days without release.",
};

export default function OperationsPage() {
  const q = useQuery({ queryKey: ["/ops/incidents"], queryFn: () => api.get<{ generatedAt: string; open: number; incidents: Incident[] }>("/ops/incidents") });
  const queue = useQuery({ queryKey: ["/work-orders/queue"], queryFn: () => api.get<Queue>("/work-orders/queue") });
  const [open, setOpen] = useState<string | null>(null);
  if (q.isLoading) return <Spinner label="Running diagnostics" />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  const d = q.data!;
  return (
    <>
      <PageHeader title="Operations & incidents" description={`Live diagnostics across stock, production and suppliers. ${d.open ? `${d.open} need attention.` : "Nothing needs attention."} Checked ${dateTime(d.generatedAt)}.`} actions={<button className="btn-secondary" onClick={() => q.refetch()}>Run checks again</button>} />
      <div className="panel mb-4 divide-y divide-surface-line">
        {d.incidents.map((i) => (
          <div key={i.type}>
            <button className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-surface-sunken" aria-expanded={open === i.type} onClick={() => setOpen(open === i.type ? null : i.type)}>
              <span className={clsx("h-2.5 w-2.5 shrink-0 rounded-full", i.severity === "HIGH" ? "bg-bad-600" : i.severity === "MEDIUM" ? "bg-warn-600" : i.severity === "LOW" ? "bg-info-600" : "bg-ok-600")} aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block font-medium">{TITLE[i.type] ?? humanize(i.type)}</span>
                <span className="block text-[12.5px] text-ink-soft">{WHAT[i.type]}</span>
              </span>
              <span className="num font-display text-[22px] font-semibold">{i.count}</span>
              <StatusBadge status={i.severity} label={i.severity === "OK" ? "Clear" : humanize(i.severity)} />
            </button>
            {open === i.type && (
              <div className="bg-surface-sunken/60 px-4 pb-4 pt-1">
                {i.evidence.length ? (
                  <pre className="max-h-72 overflow-auto rounded border border-surface-line bg-surface-raised p-3 text-[12px] leading-relaxed">{JSON.stringify(i.evidence, null, 2)}</pre>
                ) : <p className="text-[13px] text-ink-soft">No evidence rows — this check is clear.</p>}
                <p className="mt-2 text-[12.5px] text-ink-soft">Investigation and resolution steps: <code>{i.runbook}</code></p>
              </div>
            )}
          </div>
        ))}
      </div>
      <Section title="Production queue by work center">
        {queue.data ? (
          <table className="w-full text-[13.5px]">
            <thead><tr><th className="th">Work center</th><th className="th text-right">Open orders</th><th className="th text-right">Overdue</th><th className="th text-right">Queued load</th><th className="th text-right">Days of backlog</th><th className="th">State</th></tr></thead>
            <tbody>{queue.data.workCenters.map((w) => <tr key={w.workCenter.code}><td className="td"><span className="font-medium">{w.workCenter.code}</span> <span className="text-ink-faint">{w.workCenter.name}</span></td><td className="td num text-right">{w.openOrders}</td><td className={clsx("td num text-right", w.overdue && "text-bad-600")}>{w.overdue}</td><td className="td num text-right">{w.loadHours} h</td><td className="td num text-right">{w.daysOfBacklog}</td><td className="td"><StatusBadge status={w.status} label={w.status === "OK" ? "Within capacity" : w.status === "WATCH" ? "Watch" : "Backlog"} /></td></tr>)}</tbody>
          </table>
        ) : <Spinner />}
      </Section>
      <p className="mt-3 text-[12px] text-ink-faint">Report date {date(new Date())}. Runbooks are in docs/INCIDENTS.md in the repository.</p>
    </>
  );
}

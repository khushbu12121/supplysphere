import clsx from "clsx";
import Link from "next/link";

interface Station {
  label: string;
  href: string;
  value: number | null | undefined;
  sub: string;
  alert?: number | null;
  alertLabel?: string;
}

/**
 * The plant's material flow as a single line, left to right — the way a shop-floor
 * board reads. Each station shows its work-in-queue; red flags mark the stations
 * that need someone today.
 */
export function FlowBoard({ k }: { k: Record<string, number | null> }) {
  const stations: Station[] = [
    { label: "Procure", href: "/purchase-orders", value: k.pendingApprovals, sub: "awaiting approval", alert: null },
    { label: "Inbound", href: "/receipts", value: k.openPurchaseOrders, sub: "open purchase orders", alert: k.overduePurchaseOrders, alertLabel: "overdue" },
    { label: "Store", href: "/inventory", value: k.skusBelowReorder, sub: "SKUs below reorder", alert: null },
    { label: "Produce", href: "/work-orders", value: k.activeWorkOrders, sub: `active · ${k.plannedWorkOrders ?? 0} planned`, alert: k.failedWorkOrders, alertLabel: "failed" },
    { label: "Inspect", href: "/quality", value: k.batchesAwaitingQc, sub: "batches awaiting QC", alert: k.batchesOnHold, alertLabel: "on hold" },
    { label: "Ship", href: "/dispatch", value: k.dispatchesOpen, sub: `open · ${k.dispatchesShipped ?? 0} shipped`, alert: null },
  ];
  return (
    <section aria-label="Material flow" className="mb-6 overflow-x-auto rounded-lg bg-graphite-900 text-graphite-300">
      <ol className="flex min-w-[760px]">
        {stations.map((s, i) => (
          <li key={s.label} className="relative flex-1">
            <Link href={s.href} className="group block h-full px-4 pb-4 pt-3 hover:bg-graphite-800">
              <div className="flex items-center gap-2 text-[12.5px]">
                <span className={clsx("h-2 w-2 rounded-full", s.alert ? "bg-bad-600" : (s.value ?? 0) > 0 ? "bg-amber-500" : "bg-graphite-500")} aria-hidden />
                <span className="font-medium text-white">{s.label}</span>
              </div>
              <div className="num mt-2 font-display text-[34px] font-semibold leading-none text-white">{s.value ?? 0}</div>
              <div className="mt-1 text-[12px]">{s.sub}</div>
              {!!s.alert && (
                <div className="mt-2 inline-flex rounded bg-bad-600/90 px-1.5 py-0.5 text-[11.5px] font-medium text-white">
                  {s.alert} {s.alertLabel}
                </div>
              )}
            </Link>
            {i < stations.length - 1 && (
              <svg className="absolute -right-2 top-1/2 z-10 h-6 w-4 -translate-y-1/2 text-graphite-700" viewBox="0 0 16 24" aria-hidden>
                <path d="M2 2 L13 12 L2 22" fill="none" stroke="currentColor" strokeWidth="2.5" />
              </svg>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

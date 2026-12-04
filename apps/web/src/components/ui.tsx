"use client";
import clsx from "clsx";
import { AlertTriangle, Inbox, Loader2, RotateCw } from "lucide-react";
import { cloneElement, isValidElement, useId } from "react";
import { humanize } from "@/lib/format";

type Tone = "neutral" | "ok" | "warn" | "bad" | "info" | "amber";

/** Every workflow status in the system maps to one tone — consistent meaning across modules. */
const STATUS_TONE: Record<string, Tone> = {
  DRAFT: "neutral", PENDING_APPROVAL: "amber", APPROVED: "info", SENT: "info", ACKNOWLEDGED: "info", PARTIALLY_RECEIVED: "warn", RECEIVED: "ok", CLOSED: "neutral", CANCELLED: "neutral",
  PLANNED: "neutral", MATERIALS_RESERVED: "info", RELEASED: "ok", IN_PROGRESS: "amber", COMPLETED: "ok", FAILED: "bad",
  PENDING_QC: "amber", ON_HOLD: "warn", PASSED: "info", REJECTED: "bad",
  PASS: "ok", FAIL: "bad", HOLD: "warn", RELEASE: "ok",
  ALLOCATED: "info", SHIPPED: "info", DELIVERED: "ok",
  AVAILABLE: "ok", QUARANTINE: "warn",
  ACTIVE: "ok", OBSOLETE: "neutral", BLOCKED: "bad",
  QUEUED: "neutral", RUNNING: "amber",
  OK: "ok", WATCH: "warn", BACKLOG: "bad", HIGH: "bad", MEDIUM: "warn", LOW: "info", INFO: "neutral", CRITICAL: "bad",
  BUY: "info", MAKE: "amber",
};

const TONE_CLS: Record<Tone, string> = {
  neutral: "bg-surface-sunken text-ink-soft ring-surface-line",
  ok: "bg-ok-50 text-ok-700 ring-ok-600/20",
  warn: "bg-warn-50 text-warn-600 ring-warn-600/25",
  bad: "bg-bad-50 text-bad-700 ring-bad-600/20",
  info: "bg-info-50 text-info-600 ring-info-600/20",
  amber: "bg-amber-50 text-amber-700 ring-amber-600/30",
};

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  const tone = STATUS_TONE[status] ?? "neutral";
  return (
    <span className={clsx("inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[12px] font-medium ring-1 ring-inset whitespace-nowrap", TONE_CLS[tone])}>
      <span className={clsx("h-1.5 w-1.5 rounded-full", { "bg-ink-faint": tone === "neutral", "bg-ok-600": tone === "ok", "bg-warn-600": tone === "warn", "bg-bad-600": tone === "bad", "bg-info-600": tone === "info", "bg-amber-500": tone === "amber" })} />
      {label ?? humanize(status)}
    </span>
  );
}

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: React.ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-[26px] font-semibold leading-tight">{title}</h1>
        {description && <p className="mt-0.5 max-w-[70ch] text-ink-soft">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function Kpi({ label, value, hint, tone = "neutral", href }: { label: string; value: React.ReactNode; hint?: string; tone?: "neutral" | "attention" | "bad"; href?: string }) {
  const body = (
    <div className={clsx("panel h-full px-4 py-3", tone === "attention" && "border-l-[3px] border-l-amber-500", tone === "bad" && "border-l-[3px] border-l-bad-600")}>
      <div className="text-[12.5px] text-ink-soft">{label}</div>
      <div className="num mt-0.5 font-display text-[26px] font-semibold leading-none">{value}</div>
      {hint && <div className="mt-1 text-[12px] text-ink-faint">{hint}</div>}
    </div>
  );
  return href ? <a href={href} className="block rounded-lg hover:ring-2 hover:ring-amber-500/30">{body}</a> : body;
}

export function Spinner({ label = "Loading" }: { label?: string }) {
  return (
    <div role="status" className="flex items-center gap-2 px-4 py-10 text-ink-soft justify-center">
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> {label}…
    </div>
  );
}

export function EmptyState({ title, hint, action }: { title: string; hint?: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center">
      <Inbox className="h-7 w-7 text-ink-faint" aria-hidden />
      <div className="font-medium">{title}</div>
      {hint && <p className="max-w-[48ch] text-[13px] text-ink-soft">{hint}</p>}
      {action}
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const msg = error instanceof Error ? error.message : "The data could not be loaded.";
  return (
    <div role="alert" className="flex flex-col items-center gap-2 px-4 py-10 text-center">
      <AlertTriangle className="h-6 w-6 text-bad-600" aria-hidden />
      <div className="font-medium">Couldn’t load this view</div>
      <p className="max-w-[56ch] text-[13px] text-ink-soft">{msg}</p>
      {onRetry && (
        <button className="btn-secondary btn-sm" onClick={onRetry}>
          <RotateCw className="h-3.5 w-3.5" /> Try again
        </button>
      )}
    </div>
  );
}

export function Tabs<T extends string>({ value, onChange, tabs }: { value: T; onChange: (v: T) => void; tabs: { id: T; label: string; count?: number }[] }) {
  return (
    <div role="tablist" className="mb-4 flex gap-1 overflow-x-auto border-b border-surface-line">
      {tabs.map((t) => (
        <button
          key={t.id}
          role="tab"
          aria-selected={value === t.id}
          onClick={() => onChange(t.id)}
          className={clsx("-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-[13.5px] font-medium", value === t.id ? "border-amber-500 text-ink" : "border-transparent text-ink-soft hover:text-ink")}
        >
          {t.label}
          {t.count !== undefined && <span className="num ml-1.5 rounded bg-surface-sunken px-1.5 text-[11.5px] text-ink-soft">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Field({ label, error, children, hint }: { label: string; error?: string; hint?: string; children: React.ReactNode }) {
  const id = useId();
  const describedBy = error ? `${id}-err` : hint ? `${id}-hint` : undefined;
  const control = isValidElement(children)
    ? cloneElement(children as React.ReactElement<Record<string, unknown>>, { id, "aria-invalid": error ? true : undefined, "aria-describedby": describedBy })
    : children;
  return (
    <div>
      <label htmlFor={id} className="label">{label}</label>
      {control}
      {hint && !error && <span id={`${id}-hint`} className="mt-1 block text-[12px] text-ink-faint">{hint}</span>}
      {error && <span id={`${id}-err`} className="mt-1 block text-[12px] text-bad-600" role="alert">{error}</span>}
    </div>
  );
}

export function Section({ title, actions, children, className }: { title: string; actions?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section className={clsx("panel", className)}>
      <div className="flex items-center justify-between gap-2 border-b border-surface-line px-4 py-2.5">
        <h2 className="text-[16px] font-semibold">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

export function KeyValue({ items }: { items: [string, React.ReactNode][] }) {
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-2 px-4 py-3 sm:grid-cols-3 lg:grid-cols-4">
      {items.map(([k, v]) => (
        <div key={k} className="min-w-0">
          <dt className="text-[12px] text-ink-faint">{k}</dt>
          <dd className="truncate font-medium">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

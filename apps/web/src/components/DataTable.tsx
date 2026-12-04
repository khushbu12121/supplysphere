"use client";
import clsx from "clsx";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { EmptyState, ErrorState, Spinner } from "./ui";

export interface Column<T> {
  key: string;
  header: string;
  render: (row: T) => React.ReactNode;
  align?: "left" | "right";
  sortable?: boolean;
  className?: string;
}

interface Props<T> {
  columns: Column<T>[];
  rows: T[] | undefined;
  loading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  rowKey: (row: T) => string;
  onRowClick?: (row: T) => void;
  empty?: { title: string; hint?: string; action?: React.ReactNode };
  // server-side controls (optional)
  search?: { value: string; onChange: (v: string) => void; placeholder?: string };
  sort?: { key?: string; order: "asc" | "desc"; onChange: (key: string, order: "asc" | "desc") => void };
  pagination?: { page: number; totalPages: number; total: number; onPage: (p: number) => void };
  toolbar?: React.ReactNode;
  dense?: boolean;
}

export function DataTable<T>({ columns, rows, loading, error, onRetry, rowKey, onRowClick, empty, search, sort, pagination, toolbar, dense }: Props<T>) {
  const [q, setQ] = useState(search?.value ?? "");
  // Debounce search so typing doesn't fire a request per keystroke.
  useEffect(() => {
    if (!search) return;
    const t = setTimeout(() => q !== search.value && search.onChange(q), 300);
    return () => clearTimeout(t);
  }, [q, search]);

  return (
    <div className="panel overflow-hidden">
      {(search || toolbar) && (
        <div className="flex flex-wrap items-center gap-2 border-b border-surface-line px-3 py-2">
          {search && (
            <div className="relative w-full max-w-xs">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-ink-faint" aria-hidden />
              <input aria-label="Search" className="input h-9 pl-8" value={q} onChange={(e) => setQ(e.target.value)} placeholder={search.placeholder ?? "Search"} />
            </div>
          )}
          <div className="ml-auto flex flex-wrap items-center gap-2">{toolbar}</div>
        </div>
      )}
      {error ? (
        <ErrorState error={error} onRetry={onRetry} />
      ) : loading && !rows ? (
        <Spinner />
      ) : !rows?.length ? (
        <EmptyState title={empty?.title ?? "Nothing here yet"} hint={empty?.hint} action={empty?.action} />
      ) : (
        <div className="overflow-x-auto">
          <table className={clsx("w-full border-collapse", dense ? "text-[13px]" : "text-[13.5px]")}>
            <thead>
              <tr>
                {columns.map((c) => {
                  const active = sort?.key === c.key;
                  return (
                    <th key={c.key} scope="col" className={clsx("th", c.align === "right" && "text-right")} aria-sort={active ? (sort!.order === "asc" ? "ascending" : "descending") : undefined}>
                      {c.sortable && sort ? (
                        <button className="inline-flex items-center gap-1 hover:text-ink" onClick={() => sort.onChange(c.key, active && sort.order === "desc" ? "asc" : "desc")}>
                          {c.header}
                          {active && (sort.order === "asc" ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />)}
                        </button>
                      ) : (
                        c.header
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className={clsx(loading && "opacity-60")}>
              {rows.map((r) => (
                <tr
                  key={rowKey(r)}
                  onClick={onRowClick ? () => onRowClick(r) : undefined}
                  onKeyDown={onRowClick ? (e) => e.key === "Enter" && onRowClick(r) : undefined}
                  tabIndex={onRowClick ? 0 : undefined}
                  className={clsx(onRowClick && "cursor-pointer hover:bg-amber-50/50 focus:bg-amber-50/60 focus:outline-none")}
                >
                  {columns.map((c) => (
                    <td key={c.key} className={clsx("td", c.align === "right" && "num text-right", c.className)}>
                      {c.render(r)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {pagination && pagination.total > 0 && (
        <div className="flex items-center justify-between border-t border-surface-line px-3 py-2 text-[12.5px] text-ink-soft">
          <span className="num">
            {pagination.total} record{pagination.total === 1 ? "" : "s"}
          </span>
          <div className="flex items-center gap-1">
            <button className="btn-ghost btn-sm" aria-label="Previous page" disabled={pagination.page <= 1} onClick={() => pagination.onPage(pagination.page - 1)}>
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="num px-1">
              Page {pagination.page} of {pagination.totalPages}
            </span>
            <button className="btn-ghost btn-sm" aria-label="Next page" disabled={pagination.page >= pagination.totalPages} onClick={() => pagination.onPage(pagination.page + 1)}>
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

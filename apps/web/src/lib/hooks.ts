"use client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, errorText, Page } from "./api";
import { useToast } from "@/components/overlay";

/** Paginated, searchable, sortable server list. */
export function useList<T>(path: string, extra: Record<string, string | undefined> = {}, initial: { sort?: string; order?: "asc" | "desc"; q?: string } = {}) {
  const [page, setPage] = useState(1);
  const [q, setQ] = useState(initial.q ?? "");
  const [sort, setSort] = useState<{ key?: string; order: "asc" | "desc" }>({ key: initial.sort, order: initial.order ?? "desc" });
  const params = new URLSearchParams({ page: String(page), pageSize: "20", ...(q ? { q } : {}), ...(sort.key ? { sort: sort.key, order: sort.order } : {}) });
  for (const [k, v] of Object.entries(extra)) if (v) params.set(k, v);
  const query = useQuery({ queryKey: [path, params.toString()], queryFn: () => api.page<T>(`${path}?${params}`), placeholderData: (prev: Page<T> | undefined) => prev });
  return {
    ...query,
    rows: query.data?.data,
    tableProps: {
      rows: query.data?.data,
      loading: query.isFetching,
      error: query.error,
      onRetry: () => query.refetch(),
      search: { value: q, onChange: (v: string) => { setQ(v); setPage(1); } },
      sort: { key: sort.key, order: sort.order, onChange: (key: string, order: "asc" | "desc") => setSort({ key, order }) },
      pagination: query.data ? { page, totalPages: query.data.meta.totalPages, total: query.data.meta.total, onPage: setPage } : undefined,
    },
    setPage,
  };
}

/** Mutation with success/error toast and cache invalidation of the given keys. */
export function useAction<TVars, TRes = unknown>(fn: (v: TVars) => Promise<TRes>, opts: { success?: string | ((r: TRes) => string); invalidate?: string[]; onSuccess?: (r: TRes) => void } = {}) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: fn,
    onSuccess: (r) => {
      if (opts.success) toast.ok(typeof opts.success === "function" ? opts.success(r) : opts.success);
      for (const k of opts.invalidate ?? []) qc.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith(k) });
      opts.onSuccess?.(r);
    },
    onError: (e) => toast.error(errorText(e)),
  });
}

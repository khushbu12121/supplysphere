/**
 * API client. Same-origin `/api/v1` (Next rewrites to Express).
 * Access token in memory, refresh token in sessionStorage (cleared with the tab).
 * On 401 the client rotates the refresh token once and retries the request.
 * Authorization is enforced by the API; the UI only hides what a role can't use.
 */
export interface ApiErrorBody {
  code: string;
  message: string;
  details?: unknown;
  requestId?: string;
}

export class ApiError extends Error {
  constructor(public status: number, public body: ApiErrorBody) {
    super(body.message);
  }
}

export interface Page<T> {
  data: T[];
  meta: { page: number; pageSize: number; total: number; totalPages: number };
}

const RT_KEY = "ss.refresh";
let accessToken: string | null = null;
let refreshing: Promise<boolean> | null = null;
let onAuthLost: (() => void) | null = null;

export const tokens = {
  set(access: string, refresh?: string) {
    accessToken = access;
    if (refresh && typeof window !== "undefined") sessionStorage.setItem(RT_KEY, refresh);
  },
  clear() {
    accessToken = null;
    if (typeof window !== "undefined") sessionStorage.removeItem(RT_KEY);
  },
  refreshToken: () => (typeof window !== "undefined" ? sessionStorage.getItem(RT_KEY) : null),
  hasAccess: () => !!accessToken,
  onAuthLost(fn: () => void) {
    onAuthLost = fn;
  },
};

async function refresh(): Promise<boolean> {
  const rt = tokens.refreshToken();
  if (!rt) return false;
  if (!refreshing) {
    refreshing = fetch("/api/v1/auth/refresh", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: rt }) })
      .then(async (r) => {
        if (!r.ok) return false;
        const j = await r.json();
        tokens.set(j.data.accessToken, j.data.refreshToken);
        return true;
      })
      .catch(() => false)
      .finally(() => setTimeout(() => (refreshing = null), 0));
  }
  return refreshing;
}

type Opts = { method?: string; body?: unknown; raw?: boolean; headers?: Record<string, string>; text?: string };

export async function request<T = unknown>(path: string, opts: Opts = {}, retried = false): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  let body: BodyInit | undefined;
  if (opts.text !== undefined) {
    body = opts.text;
    headers["content-type"] ??= "text/plain";
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["content-type"] = "application/json";
  }
  const res = await fetch(`/api/v1${path}`, { method: opts.method ?? (body ? "POST" : "GET"), headers, body });
  if (res.status === 401 && !retried && !path.startsWith("/auth/login")) {
    if (await refresh()) return request<T>(path, opts, true);
    tokens.clear();
    onAuthLost?.();
  }
  if (opts.raw && res.ok) return (await res.text()) as T;
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    throw new ApiError(
      res.status,
      json?.error ?? (json?.data ? { code: "VALIDATION_ERROR", message: "Some rows failed validation", details: json.data } : { code: "NETWORK_ERROR", message: res.status >= 500 ? "The server could not complete the request. Try again." : `Request failed (${res.status})` }),
    );
  }
  return json as T;
}

export const api = {
  get: <T>(p: string) => request<{ data: T }>(p).then((r) => r.data),
  page: <T>(p: string) => request<Page<T>>(p),
  post: <T>(p: string, body?: unknown, headers?: Record<string, string>) => request<{ data: T }>(p, { method: "POST", body: body ?? {}, headers }).then((r) => r.data),
  patch: <T>(p: string, body: unknown) => request<{ data: T }>(p, { method: "PATCH", body }).then((r) => r.data),
  text: (p: string) => request<string>(p, { raw: true }),
  postText: <T>(p: string, text: string, contentType = "text/plain") => request<{ data: T }>(p, { method: "POST", text, headers: { "content-type": contentType } }),
};

export function qs(params: Record<string, string | number | boolean | undefined | null>) {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") s.set(k, String(v));
  const out = s.toString();
  return out ? `?${out}` : "";
}

/** Human message for an error, including field-level validation details. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const d = e.body.details;
    if (Array.isArray(d) && d.length && typeof d[0] === "object" && d[0] && "message" in d[0]) {
      return `${e.body.message}: ${(d as { path?: string; message: string }[]).map((x) => (x.path ? `${x.path} — ${x.message}` : x.message)).join("; ")}`;
    }
    if (d && typeof d === "object" && "shortages" in (d as object)) {
      const s = (d as { shortages: { sku: string; required: number }[] }).shortages;
      return `${e.body.message}. Short: ${s.map((x) => `${x.sku} (needs ${x.required})`).join(", ")}`;
    }
    return e.body.message;
  }
  return e instanceof Error ? e.message : "Something went wrong";
}

export const newIdempotencyKey = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

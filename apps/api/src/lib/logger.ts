import pino from "pino";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === "test" ? "silent" : "info"),
  base: { service: "supplysphere-api" },
  redact: { paths: ["req.headers.authorization", "req.headers.cookie", "password", "refreshToken", "*.password"], censor: "[REDACTED]" },
});

/** Minimal in-process metrics exposed at /metrics (Prometheus text format). */
export const metrics = {
  requests: new Map<string, number>(),
  durations: new Map<string, { sum: number; count: number }>(),
  counters: new Map<string, number>(),
  inc(name: string, by = 1) {
    this.counters.set(name, (this.counters.get(name) ?? 0) + by);
  },
  observe(route: string, status: number, ms: number) {
    const key = `${route}|${status}`;
    this.requests.set(key, (this.requests.get(key) ?? 0) + 1);
    const d = this.durations.get(route) ?? { sum: 0, count: 0 };
    d.sum += ms;
    d.count += 1;
    this.durations.set(route, d);
  },
  render(): string {
    const lines = ["# TYPE http_requests_total counter"];
    for (const [k, v] of this.requests) {
      const [route, status] = k.split("|");
      lines.push(`http_requests_total{route="${route}",status="${status}"} ${v}`);
    }
    lines.push("# TYPE http_request_duration_ms_avg gauge");
    for (const [route, d] of this.durations) lines.push(`http_request_duration_ms_avg{route="${route}"} ${(d.sum / d.count).toFixed(2)}`);
    lines.push("# TYPE supplysphere_events_total counter");
    for (const [k, v] of this.counters) lines.push(`supplysphere_events_total{event="${k}"} ${v}`);
    return lines.join("\n") + "\n";
  },
};

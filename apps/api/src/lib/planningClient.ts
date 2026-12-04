import { config } from "../config";
import { AppError, unavailable } from "./errors";
import { logger, metrics } from "./logger";

/**
 * Client for the stateless FastAPI planning/analytics service.
 * Compute calls are pure functions of their payload, so retries are safe.
 * Timeouts: PLANNING_TIMEOUT_MS per attempt; 3 attempts with backoff on network/5xx.
 */
export async function callPlanning<T>(path: string, body: unknown, requestId?: string): Promise<T> {
  let lastErr = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), config.planningTimeoutMs);
    try {
      const res = await fetch(`${config.planningUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-request-id": requestId ?? "" },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const json = (await res.json().catch(() => ({}))) as { detail?: unknown };
      if (res.ok) return json as T;
      if (res.status >= 400 && res.status < 500) {
        throw new AppError(422, "PLANNING_INPUT_REJECTED", "Planning service rejected the dataset", json.detail);
      }
      lastErr = `HTTP ${res.status}`;
    } catch (e) {
      if (e instanceof AppError) throw e;
      lastErr = (e as Error).name === "AbortError" ? "timeout" : (e as Error).message;
    } finally {
      clearTimeout(timer);
    }
    metrics.inc("planning_retry");
    await new Promise((r) => setTimeout(r, 150 * attempt));
  }
  logger.warn({ path, lastErr, requestId }, "planning service unavailable");
  throw unavailable(`Planning service unavailable (${lastErr}). Transactional features are unaffected; retry shortly.`);
}

import Redis from "ioredis";
import { config } from "../config";
import { logger } from "./logger";

let client: Redis | null = null;
let disabled = !config.redisUrl || config.isTest;

export function redis(): Redis | null {
  if (disabled) return null;
  if (!client) {
    client = new Redis(config.redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: true, lazyConnect: false });
    client.on("error", (e) => logger.debug({ err: e.message }, "redis error"));
  }
  return client;
}

/** Read-through cache. Redis being down never breaks a request — it just recomputes. */
export async function cached<T>(key: string, ttlSeconds: number, fn: () => Promise<T>): Promise<T> {
  const r = redis();
  if (r && r.status === "ready") {
    try {
      const hit = await r.get(key);
      if (hit) return JSON.parse(hit) as T;
    } catch {
      /* fall through */
    }
  }
  const v = await fn();
  if (r && r.status === "ready") r.set(key, JSON.stringify(v), "EX", ttlSeconds).catch(() => undefined);
  return v;
}

export async function invalidate(prefix: string) {
  const r = redis();
  if (!r || r.status !== "ready") return;
  const keys = await r.keys(`${prefix}*`);
  if (keys.length) await r.del(...keys);
}

export async function closeRedis() {
  disabled = true;
  if (client) await client.quit().catch(() => undefined);
}

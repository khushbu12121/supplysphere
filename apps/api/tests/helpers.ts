import request from "supertest";
import { createApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import { DEMO_PASSWORD, seed } from "../prisma/seed";

export const app = createApp();
export { prisma };

export const EMAILS = {
  admin: "admin@supplysphere.test",
  procurement: "procurement@supplysphere.test",
  buyer2: "buyer2@supplysphere.test",
  finance: "finance@supplysphere.test",
  warehouse: "warehouse@supplysphere.test",
  warehouseChennai: "warehouse.chennai@supplysphere.test",
  planner: "planner@supplysphere.test",
  quality: "quality@supplysphere.test",
  supplier: "supplier@supplysphere.test",
} as const;
export type Who = keyof typeof EMAILS;

const tokenCache = new Map<string, string>();

export async function resetDb() {
  tokenCache.clear();
  return seed({ quiet: true });
}

export async function login(who: Who) {
  const cached = tokenCache.get(who);
  if (cached) return cached;
  const r = await request(app).post("/api/v1/auth/login").send({ email: EMAILS[who], password: DEMO_PASSWORD });
  if (r.status !== 200) throw new Error(`login failed for ${who}: ${r.status} ${JSON.stringify(r.body)}`);
  tokenCache.set(who, r.body.data.accessToken);
  return r.body.data.accessToken as string;
}

/** Authenticated request: await call("planner", "post", "/work-orders", body) */
export async function call(who: Who, method: "get" | "post" | "patch", url: string, body?: unknown, headers: Record<string, string> = {}) {
  const tok = await login(who);
  let r = request(app)[method](`/api/v1${url}`).set("Authorization", `Bearer ${tok}`);
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  if (body !== undefined) r = typeof body === "string" ? r.set("content-type", headers["content-type"] ?? "text/plain").send(body) : r.send(body as object);
  return r;
}

export const item = (sku: string) => prisma.item.findUniqueOrThrow({ where: { sku } });
export const wh = (code: string) => prisma.warehouse.findUniqueOrThrow({ where: { code } });
export async function balance(sku: string, whCode = "WH-PUNE") {
  const [i, w] = await Promise.all([item(sku), wh(whCode)]);
  const b = await prisma.stockBalance.findUnique({ where: { itemId_warehouseId: { itemId: i.id, warehouseId: w.id } } });
  return { onHand: Number(b?.onHand ?? 0), reserved: Number(b?.reserved ?? 0) };
}
export async function ledgerSum(sku: string, whCode = "WH-PUNE") {
  const [i, w] = await Promise.all([item(sku), wh(whCode)]);
  const r = await prisma.stockLedger.aggregate({ where: { itemId: i.id, warehouseId: w.id }, _sum: { qty: true } });
  return Number(r._sum.qty ?? 0);
}
export const days = (n: number) => new Date(Date.now() + n * 86400000).toISOString();

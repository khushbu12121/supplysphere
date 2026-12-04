/**
 * Background jobs: BullMQ on Redis, with a durable JobRecord row in Postgres per job.
 * - dedupeKey makes enqueue idempotent (same PO can't be transmitted twice).
 * - Handlers must be retry-safe; BullMQ retries with exponential backoff.
 * - Exhausted jobs are marked FAILED and can be retried from /ops/jobs (controlled recovery).
 * - Without Redis (tests / degraded mode) jobs run inline so behaviour stays testable.
 */
import { Queue } from "bullmq";
import { config } from "../config";
import { logger, metrics } from "./logger";
import { prisma } from "./prisma";
import { supplierApi, withRetry } from "./adapters";

export const QUEUE = "supplysphere-jobs";

type Handler = (payload: Record<string, unknown>) => Promise<unknown>;

export const handlers: Record<string, Handler> = {
  /** Transmit an approved PO to the supplier's system and store the confirmation. */
  "supplier.sendPO": async (p) => {
    const po = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: String(p.poId) }, include: { supplier: true, lines: true } });
    const items = await prisma.item.findMany({ where: { id: { in: po.lines.map((l) => l.itemId) } } });
    const res = await withRetry(() =>
      supplierApi.sendPurchaseOrder({
        supplierCode: po.supplier.code,
        endpoint: po.supplier.apiEndpoint,
        poNumber: po.number,
        expectedDate: po.expectedDate,
        lines: po.lines.map((l) => ({ sku: items.find((i) => i.id === l.itemId)!.sku, qty: Number(l.qtyOrdered) })),
        idempotencyKey: `po-${po.id}`,
      }),
    );
    await prisma.purchaseOrder.update({ where: { id: po.id }, data: { promisedDate: new Date(res.promisedDate) } });
    return res;
  },
};

let queue: Queue | null = null;
export function getQueue() {
  if (!config.redisUrl || config.isTest) return null;
  if (!queue) {
    const u = new URL(config.redisUrl);
    queue = new Queue(QUEUE, { connection: { host: u.hostname, port: Number(u.port || 6379), password: u.password || undefined, maxRetriesPerRequest: null } });
    queue.on("error", (e) => logger.warn({ err: e.message }, "queue error"));
  }
  return queue;
}

export async function runJob(jobRecordId: string) {
  const rec = await prisma.jobRecord.update({ where: { id: jobRecordId }, data: { status: "RUNNING", attempts: { increment: 1 } } });
  try {
    const result = await handlers[rec.name](rec.payload as Record<string, unknown>);
    await prisma.jobRecord.update({ where: { id: rec.id }, data: { status: "COMPLETED", result: (result ?? {}) as object, lastError: null } });
    metrics.inc(`job_completed:${rec.name}`);
    return result;
  } catch (e) {
    await prisma.jobRecord.update({ where: { id: rec.id }, data: { status: "FAILED", lastError: (e as Error).message.slice(0, 500) } });
    metrics.inc(`job_failed:${rec.name}`);
    throw e;
  }
}

export async function enqueue(name: keyof typeof handlers, payload: Record<string, unknown>, dedupeKey?: string) {
  if (dedupeKey) {
    const existing = await prisma.jobRecord.findUnique({ where: { dedupeKey } });
    if (existing && existing.status !== "FAILED") return existing;
    if (existing) return retryJob(existing.id);
  }
  const rec = await prisma.jobRecord.create({ data: { queue: QUEUE, name, payload: payload as object, dedupeKey } });
  await dispatch(rec.id);
  return prisma.jobRecord.findUniqueOrThrow({ where: { id: rec.id } });
}

async function dispatch(id: string) {
  const q = getQueue();
  if (q) {
    try {
      await q.add("run", { jobRecordId: id }, { jobId: `${id}-${Date.now()}`, attempts: 4, backoff: { type: "exponential", delay: 1000 }, removeOnComplete: 500, removeOnFail: 1000 });
      return;
    } catch (e) {
      logger.warn({ err: (e as Error).message }, "redis unavailable, running job inline");
    }
  }
  await runJob(id).catch(() => undefined); // failure already recorded on JobRecord
}

export async function retryJob(id: string) {
  await prisma.jobRecord.update({ where: { id }, data: { status: "QUEUED" } });
  await dispatch(id);
  return prisma.jobRecord.findUniqueOrThrow({ where: { id } });
}

/**
 * Background worker (separate process/container). Consumes BullMQ jobs whose durable
 * state lives in Postgres JobRecord rows; failures are recorded for /ops/jobs recovery.
 */
import { Worker } from "bullmq";
import { config } from "./config";
import { QUEUE, runJob } from "./lib/jobs";
import { logger } from "./lib/logger";
import { prisma } from "./lib/prisma";

if (!config.redisUrl) {
  logger.error("REDIS_URL is required for the worker");
  process.exit(1);
}
const u = new URL(config.redisUrl);
const worker = new Worker(
  QUEUE,
  async (job) => {
    logger.info({ jobId: job.id, attempt: job.attemptsMade + 1 }, "processing job");
    return runJob(job.data.jobRecordId as string);
  },
  { connection: { host: u.hostname, port: Number(u.port || 6379), password: u.password || undefined, maxRetriesPerRequest: null }, concurrency: 4 },
);
worker.on("failed", (job, err) => logger.warn({ jobId: job?.id, attempts: job?.attemptsMade, err: err.message }, "job attempt failed"));
worker.on("ready", () => logger.info("worker ready"));

async function shutdown() {
  logger.info("worker shutting down");
  await worker.close();
  await prisma.$disconnect();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

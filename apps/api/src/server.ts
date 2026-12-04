import { createApp } from "./app";
import { config } from "./config";
import { closeRedis } from "./lib/cache";
import { logger } from "./lib/logger";
import { prisma } from "./lib/prisma";

const server = createApp().listen(config.port, () => logger.info({ port: config.port, env: config.env }, "SupplySphere API listening"));

/** Graceful shutdown: stop accepting, let in-flight requests finish, then close pools. */
let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, "shutting down");
  const force = setTimeout(() => process.exit(1), 10_000);
  server.close(async () => {
    await prisma.$disconnect().catch(() => undefined);
    await closeRedis();
    clearTimeout(force);
    process.exit(0);
  });
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

/**
 * Migration runner compatible with `prisma migrate deploy`.
 *
 * Applies prisma/migrations/<name>/migration.sql in order, each in its own
 * transaction, and records it in `_prisma_migrations` with the same checksum
 * Prisma uses (sha256 of the file). Prisma CLI therefore sees the same history.
 * Used where the Prisma schema-engine binary is unavailable (offline sandboxes).
 *
 *   tsx scripts/migrate.ts            # apply pending
 *   tsx scripts/migrate.ts --reset    # drop schema + apply all (dev/test only)
 */
import "dotenv/config";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";

export async function migrate(databaseUrl: string, opts: { reset?: boolean; quiet?: boolean } = {}) {
  const client = new Client({ connectionString: databaseUrl.replace(/\?schema=\w+/, "") });
  await client.connect();
  const log = (m: string) => !opts.quiet && console.log(m);
  try {
    if (opts.reset) {
      if (process.env.NODE_ENV === "production") throw new Error("--reset refused in production");
      await client.query("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
      log("schema reset");
    }
    await client.query(`CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
      "id" VARCHAR(36) PRIMARY KEY NOT NULL, "checksum" VARCHAR(64) NOT NULL,
      "finished_at" TIMESTAMPTZ, "migration_name" VARCHAR(255) NOT NULL, "logs" TEXT,
      "rolled_back_at" TIMESTAMPTZ, "started_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
      "applied_steps_count" INTEGER NOT NULL DEFAULT 0)`);
    // Works from source (scripts/) and compiled output (dist/scripts/).
    const dir = [path.join(__dirname, "..", "prisma", "migrations"), path.join(__dirname, "..", "..", "prisma", "migrations")].find((d) => existsSync(d))!;
    const names = readdirSync(dir).filter((n) => existsSync(path.join(dir, n, "migration.sql"))).sort();
    const applied = new Set(
      (await client.query(`SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`)).rows.map((r) => r.migration_name),
    );
    for (const name of names) {
      if (applied.has(name)) continue;
      const sql = readFileSync(path.join(dir, name, "migration.sql"), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          `INSERT INTO "_prisma_migrations"(id, checksum, finished_at, migration_name, applied_steps_count) VALUES ($1,$2,now(),$3,1)`,
          [randomUUID(), checksum, name],
        );
        await client.query("COMMIT");
        log(`applied ${name}`);
      } catch (e) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${name} failed: ${(e as Error).message}`);
      }
    }
    log("migrations up to date");
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  migrate(process.env.DATABASE_URL!, { reset: process.argv.includes("--reset") }).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}

import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "../generated/prisma/client";
import { config } from "../config";

const adapter = new PrismaPg({ connectionString: config.databaseUrl.replace(/\?schema=\w+/, ""), max: 20 });
export const prisma = new PrismaClient({ adapter });

export type Tx = Prisma.TransactionClient;
export { Prisma };
export type DecValue = string | number | Prisma.Decimal;
export const D = (v: DecValue) => new Prisma.Decimal(v);

/** Serializable isolation is not needed: stock rows are protected by conditional
 *  UPDATEs and row locks. ReadCommitted + explicit locking keeps throughput high. */
export function tx<T>(fn: (t: Tx) => Promise<T>, timeout = 15000): Promise<T> {
  return prisma.$transaction(fn, { timeout, maxWait: 10000 });
}

export async function nextNumber(t: Tx | PrismaClient, prefix: string): Promise<string> {
  const rows = await t.$queryRaw<{ n: bigint }[]>`SELECT nextval('document_number_seq') AS n`;
  return `${prefix}-${String(rows[0].n).padStart(6, "0")}`;
}

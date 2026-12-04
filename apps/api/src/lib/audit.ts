import type { Request } from "express";
import { serialize } from "./http";
import type { Tx } from "./prisma";
import { prisma } from "./prisma";

export async function audit(
  db: Tx | typeof prisma,
  req: Pick<Request, "user" | "id"> | null,
  action: string,
  entityType: string,
  entityId: string,
  before?: unknown,
  after?: unknown,
) {
  await db.auditLog.create({
    data: {
      userId: req?.user?.id ?? null,
      action,
      entityType,
      entityId,
      before: before === undefined ? undefined : (serialize(before) as object),
      after: after === undefined ? undefined : (serialize(after) as object),
      requestId: req?.id ?? null,
    },
  });
}

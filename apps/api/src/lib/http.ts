import type { NextFunction, Request, RequestHandler, Response } from "express";
import { z, ZodError, ZodTypeAny } from "zod";
import { Prisma } from "./prisma";
import { AppError, badRequest } from "./errors";
import { logger } from "./logger";

export const ah =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) =>
    fn(req, res, next).catch(next);

/** Convert Prisma Decimal → number and BigInt → string so the JSON contract is plain. */
export function serialize(v: unknown): unknown {
  if (v === null || v === undefined) return v;
  if (Prisma.Decimal.isDecimal(v)) return Number((v as Prisma.Decimal).toString());
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(serialize);
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (k === "passwordHash" || k === "tokenHash") continue;
      out[k] = serialize(val);
    }
    return out;
  }
  return v;
}

export function ok(res: Response, data: unknown, status = 200, meta?: Record<string, unknown>) {
  return res.status(status).json({ data: serialize(data), ...(meta ? { meta } : {}) });
}

export function parse<T extends ZodTypeAny>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input);
  if (!r.success) throw badRequest("Request validation failed", r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  return r.data;
}

export const pageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
  q: z.string().trim().max(100).optional(),
  sort: z.string().max(40).optional(),
  order: z.enum(["asc", "desc"]).default("desc"),
});
export type PageQuery = z.infer<typeof pageQuery>;

export function pageArgs(p: PageQuery, allowedSort: string[], defaultSort = "createdAt") {
  const field = p.sort && allowedSort.includes(p.sort) ? p.sort : defaultSort;
  return { skip: (p.page - 1) * p.pageSize, take: p.pageSize, orderBy: { [field]: p.order } };
}

export function pageMeta(p: PageQuery, total: number) {
  return { page: p.page, pageSize: p.pageSize, total, totalPages: Math.max(1, Math.ceil(total / p.pageSize)) };
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  const requestId = req.id;
  if (err instanceof AppError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details, requestId } });
  }
  if (err instanceof ZodError) {
    return res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "Invalid input", details: err.issues, requestId } });
  }
  if (err && typeof err === "object" && "type" in err && (err as { type: string }).type === "entity.parse.failed") {
    return res.status(400).json({ error: { code: "MALFORMED_JSON", message: "Request body is not valid JSON", requestId } });
  }
  const pe = err as { code?: string; meta?: unknown; message?: string };
  if (pe?.code === "P2002") {
    return res.status(409).json({ error: { code: "DUPLICATE", message: "A record with the same unique key already exists", requestId } });
  }
  if (pe?.code === "P2025") {
    return res.status(404).json({ error: { code: "NOT_FOUND", message: "Record not found", requestId } });
  }
  // Database CHECK constraint (e.g. negative stock) reached → integrity rule violated, never a 500 leak.
  if (pe?.message && /check constraint|violates check|23514/i.test(pe.message)) {
    logger.warn({ requestId, err: pe.message }, "integrity constraint rejected write");
    return res.status(409).json({ error: { code: "INTEGRITY_VIOLATION", message: "The operation would violate a stock integrity rule", requestId } });
  }
  logger.error({ requestId, err }, "unhandled error");
  return res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred", requestId } });
}

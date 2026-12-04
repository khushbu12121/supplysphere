import type { NextFunction, Request, Response } from "express";
import { badRequest, conflict } from "./errors";
import { prisma } from "./prisma";

/**
 * Idempotency-Key support for non-idempotent POSTs (goods receipts, dispatch, shipments).
 * First call stores the response; retries with the same key replay it instead of
 * executing the side-effect twice. Keys are scoped per user + route.
 */
export function idempotent(required = false) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const key = req.header("Idempotency-Key");
    if (!key) return required ? next(badRequest("Idempotency-Key header is required for this operation")) : next();
    if (!/^[A-Za-z0-9_\-:.]{8,100}$/.test(key)) return next(badRequest("Idempotency-Key must be 8-100 safe characters"));
    const scoped = `${req.user?.id ?? "anon"}:${req.baseUrl}${req.route?.path ?? req.path}:${key}`;
    try {
      const existing = await prisma.idempotencyRecord.findUnique({ where: { key: scoped } });
      if (existing) {
        res.setHeader("Idempotent-Replayed", "true");
        return res.status(existing.statusCode).json(existing.responseBody);
      }
      const json = res.json.bind(res);
      res.json = (body: unknown) => {
        if (res.statusCode < 500) {
          prisma.idempotencyRecord
            .create({ data: { key: scoped, userId: req.user?.id ?? "anon", route: req.originalUrl, statusCode: res.statusCode, responseBody: body as object } })
            .catch(() => undefined); // concurrent duplicate → the DB unique key already protects the side-effect
        }
        return json(body);
      };
      next();
    } catch (e) {
      next(e instanceof Error ? e : conflict("IDEMPOTENCY_ERROR", "Could not process idempotency key"));
    }
  };
}

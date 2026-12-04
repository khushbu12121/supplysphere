export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (msg: string, details?: unknown) => new AppError(400, "VALIDATION_ERROR", msg, details);
export const unauthorized = (msg = "Authentication required") => new AppError(401, "UNAUTHORIZED", msg);
export const forbidden = (msg = "You do not have permission to perform this action") => new AppError(403, "FORBIDDEN", msg);
export const notFound = (entity: string) => new AppError(404, "NOT_FOUND", `${entity} not found`);
export const conflict = (code: string, msg: string, details?: unknown) => new AppError(409, code, msg, details);
export const unprocessable = (code: string, msg: string, details?: unknown) => new AppError(422, code, msg, details);
export const unavailable = (msg: string) => new AppError(503, "DEPENDENCY_UNAVAILABLE", msg);

/** Status transition guard used by every workflow entity. */
export function assertTransition<S extends string>(entity: string, from: S, to: S, allowed: Record<S, S[]>) {
  if (!allowed[from]?.includes(to)) {
    throw conflict("INVALID_STATE_TRANSITION", `${entity} cannot move from ${from} to ${to}`, { from, to, allowed: allowed[from] ?? [] });
  }
}

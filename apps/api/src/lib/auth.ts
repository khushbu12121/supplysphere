import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { config } from "../config";
import { forbidden, unauthorized } from "./errors";
import { prisma } from "./prisma";
import type { Role } from "../generated/prisma/enums";

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  supplierId: string | null;
  approvalLimit: number;
  /** null = unrestricted (all warehouses) */
  warehouseIds: string[] | null;
}

declare module "express-serve-static-core" {
  interface Request {
    user?: AuthUser;
    id: string;
  }
}

const UNRESTRICTED_ROLES: Role[] = ["ADMIN", "FINANCE_OFFICER"];

export function signAccessToken(userId: string, role: Role) {
  return jwt.sign({ role }, config.jwtAccessSecret, { subject: userId, expiresIn: config.accessTtlSeconds, issuer: "supplysphere", jwtid: randomUUID() });
}

const hash = (t: string) => createHash("sha256").update(t).digest("hex");

export async function issueRefreshToken(userId: string, familyId: string = randomUUID()) {
  const token = randomBytes(48).toString("base64url");
  const rec = await prisma.refreshToken.create({
    data: { userId, familyId, tokenHash: hash(token), expiresAt: new Date(Date.now() + config.refreshTtlDays * 86400_000) },
  });
  return { token, id: rec.id, familyId };
}

/** Refresh-token rotation with reuse detection: presenting an already-rotated
 *  token revokes the whole token family (likely theft). */
export async function rotateRefreshToken(token: string) {
  const rec = await prisma.refreshToken.findUnique({ where: { tokenHash: hash(token) }, include: { user: true } });
  if (!rec) throw unauthorized("Invalid refresh token");
  // Grace window: a token rotated a few seconds ago (two tabs/reloads racing) may be used once more
  // to get a fresh token in the same family. Only rotated tokens (replacedBy set) qualify — never ones
  // revoked by logout or theft detection. Older reuse is treated as theft → revoke the family.
  const graceMs = config.refreshReuseGraceSeconds * 1000;
  if (rec.revokedAt && rec.replacedBy && graceMs > 0 && Date.now() - rec.revokedAt.getTime() < graceMs && rec.user.active && rec.expiresAt > new Date()
      && (await prisma.refreshToken.count({ where: { familyId: rec.familyId, revokedAt: null } })) > 0) { // family not logged out / revoked
    const next = await issueRefreshToken(rec.userId, rec.familyId);
    return { user: rec.user, refreshToken: next.token };
  }
  if (rec.revokedAt) {
    await prisma.refreshToken.updateMany({ where: { familyId: rec.familyId, revokedAt: null }, data: { revokedAt: new Date() } });
    throw unauthorized("Refresh token reuse detected; session revoked");
  }
  if (rec.expiresAt < new Date() || !rec.user.active) throw unauthorized("Refresh token expired");
  const next = await issueRefreshToken(rec.userId, rec.familyId);
  const updated = await prisma.refreshToken.updateMany({ where: { id: rec.id, revokedAt: null }, data: { revokedAt: new Date(), replacedBy: next.id } });
  if (updated.count === 0) throw unauthorized("Refresh token already used");
  return { user: rec.user, refreshToken: next.token };
}

export async function revokeRefreshToken(token: string) {
  const rec = await prisma.refreshToken.findUnique({ where: { tokenHash: hash(token) } });
  if (rec) await prisma.refreshToken.updateMany({ where: { familyId: rec.familyId, revokedAt: null }, data: { revokedAt: new Date() } });
}

export async function loadAuthUser(userId: string): Promise<AuthUser | null> {
  const u = await prisma.user.findUnique({ where: { id: userId }, include: { warehouses: true } });
  if (!u || !u.active) return null;
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    supplierId: u.supplierId,
    approvalLimit: Number(u.approvalLimit),
    warehouseIds: UNRESTRICTED_ROLES.includes(u.role) ? null : u.warehouses.map((w) => w.warehouseId),
  };
}

export async function authenticate(req: Request, _res: Response, next: NextFunction) {
  try {
    const h = req.headers.authorization;
    if (!h?.startsWith("Bearer ")) throw unauthorized();
    let payload: jwt.JwtPayload;
    try {
      payload = jwt.verify(h.slice(7), config.jwtAccessSecret, { issuer: "supplysphere" }) as jwt.JwtPayload;
    } catch {
      throw unauthorized("Invalid or expired access token");
    }
    const user = await loadAuthUser(payload.sub!);
    if (!user) throw unauthorized("Account disabled");
    req.user = user;
    next();
  } catch (e) {
    next(e);
  }
}

// ---------------------------------------------------------------- RBAC
export const PERMISSIONS = {
  "supplier:read": ["ADMIN", "PROCUREMENT_OFFICER", "FINANCE_OFFICER", "WAREHOUSE_OPERATOR", "PRODUCTION_PLANNER", "QUALITY_INSPECTOR", "SUPPLIER"],
  "supplier:write": ["ADMIN", "PROCUREMENT_OFFICER"],
  "po:read": ["ADMIN", "PROCUREMENT_OFFICER", "FINANCE_OFFICER", "WAREHOUSE_OPERATOR", "PRODUCTION_PLANNER", "SUPPLIER"],
  "po:write": ["ADMIN", "PROCUREMENT_OFFICER"],
  "po:approve": ["ADMIN", "PROCUREMENT_OFFICER", "FINANCE_OFFICER"],
  "po:acknowledge": ["SUPPLIER", "ADMIN"],
  "receipt:write": ["ADMIN", "WAREHOUSE_OPERATOR"],
  "inventory:read": ["ADMIN", "PROCUREMENT_OFFICER", "FINANCE_OFFICER", "WAREHOUSE_OPERATOR", "PRODUCTION_PLANNER", "QUALITY_INSPECTOR"],
  "inventory:adjust": ["ADMIN", "WAREHOUSE_OPERATOR"],
  "item:write": ["ADMIN", "PRODUCTION_PLANNER", "PROCUREMENT_OFFICER"],
  "bom:write": ["ADMIN", "PRODUCTION_PLANNER"],
  "wo:plan": ["ADMIN", "PRODUCTION_PLANNER"],
  "wo:execute": ["ADMIN", "PRODUCTION_PLANNER", "WAREHOUSE_OPERATOR"],
  "quality:inspect": ["ADMIN", "QUALITY_INSPECTOR"],
  "dispatch:write": ["ADMIN", "WAREHOUSE_OPERATOR"],
  "planning:run": ["ADMIN", "PRODUCTION_PLANNER", "PROCUREMENT_OFFICER"],
  "analytics:read": ["ADMIN", "FINANCE_OFFICER", "PRODUCTION_PLANNER", "PROCUREMENT_OFFICER", "QUALITY_INSPECTOR"],
  "audit:read": ["ADMIN", "FINANCE_OFFICER"],
  "integration:write": ["ADMIN", "PROCUREMENT_OFFICER", "WAREHOUSE_OPERATOR"],
  "ops:manage": ["ADMIN"],
  "user:manage": ["ADMIN"],
} as const satisfies Record<string, Role[]>;
export type Permission = keyof typeof PERMISSIONS;

export const can = (role: Role, p: Permission) => (PERMISSIONS[p] as readonly Role[]).includes(role);

export const requirePerm =
  (...perms: Permission[]) =>
  (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(unauthorized());
    if (!perms.every((p) => can(req.user!.role, p))) return next(forbidden(`Role ${req.user.role} lacks ${perms.join(", ")}`));
    next();
  };

/** Resource-level authorization: plant/warehouse scope. */
export function assertWarehouseAccess(user: AuthUser, warehouseId: string) {
  if (user.warehouseIds === null) return;
  if (!user.warehouseIds.includes(warehouseId)) throw forbidden("You are not assigned to this warehouse");
}

/** Prisma `where` fragment restricting rows to the caller's warehouses. */
export function warehouseScope(user: AuthUser, field = "warehouseId") {
  return user.warehouseIds === null ? {} : { [field]: { in: user.warehouseIds } };
}

import bcrypt from "bcryptjs";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { config } from "../config";
import { audit } from "../lib/audit";
import { authenticate, issueRefreshToken, loadAuthUser, PERMISSIONS, revokeRefreshToken, rotateRefreshToken, signAccessToken, requirePerm } from "../lib/auth";
import { badRequest, conflict, notFound, unauthorized } from "../lib/errors";
import { ah, ok, pageArgs, pageMeta, pageQuery, parse } from "../lib/http";
import { prisma } from "../lib/prisma";

export const authRouter = Router();

// Brute-force protection: per-IP login attempts per 15 minutes (LOGIN_RATE_LIMIT, default 20).
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: config.isTest ? 1000 : config.loginRateLimit,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) =>
    res.status(429).json({ error: { code: "TOO_MANY_ATTEMPTS", message: "Too many sign-in attempts from this network. Wait 15 minutes and try again.", requestId: req.id } }),
});

function permissionsFor(role: string) {
  return Object.entries(PERMISSIONS).filter(([, roles]) => (roles as readonly string[]).includes(role)).map(([p]) => p);
}

authRouter.post(
  "/login",
  loginLimiter,
  ah(async (req, res) => {
    const body = parse(z.object({ email: z.string().email(), password: z.string().min(1).max(200) }), req.body);
    const user = await prisma.user.findUnique({ where: { email: body.email.toLowerCase() } });
    // Constant-ish time: always run bcrypt to avoid user enumeration by timing.
    const okPw = await bcrypt.compare(body.password, user?.passwordHash ?? "$2a$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinv");
    if (!user || !okPw || !user.active) throw unauthorized("Invalid email or password");
    const auth = (await loadAuthUser(user.id))!;
    const refresh = await issueRefreshToken(user.id);
    await audit(prisma, { user: auth, id: req.id }, "auth.login", "User", user.id);
    ok(res, {
      accessToken: signAccessToken(user.id, user.role),
      refreshToken: refresh.token,
      expiresIn: config.accessTtlSeconds,
      user: { ...auth, permissions: permissionsFor(auth.role) },
    });
  }),
);

authRouter.post(
  "/refresh",
  ah(async (req, res) => {
    const { refreshToken } = parse(z.object({ refreshToken: z.string().min(20) }), req.body);
    const { user, refreshToken: next } = await rotateRefreshToken(refreshToken);
    ok(res, { accessToken: signAccessToken(user.id, user.role), refreshToken: next, expiresIn: config.accessTtlSeconds });
  }),
);

authRouter.post(
  "/logout",
  ah(async (req, res) => {
    const { refreshToken } = parse(z.object({ refreshToken: z.string().min(20) }), req.body);
    await revokeRefreshToken(refreshToken);
    ok(res, { loggedOut: true });
  }),
);

authRouter.get(
  "/me",
  authenticate,
  ah(async (req, res) => ok(res, { ...req.user, permissions: permissionsFor(req.user!.role) })),
);

// ------------------------------------------------------------------ users (admin)
export const usersRouter = Router();
usersRouter.use(authenticate, requirePerm("user:manage"));

const roles = ["ADMIN", "PROCUREMENT_OFFICER", "SUPPLIER", "WAREHOUSE_OPERATOR", "PRODUCTION_PLANNER", "QUALITY_INSPECTOR", "FINANCE_OFFICER"] as const;

usersRouter.get(
  "/",
  ah(async (req, res) => {
    const p = parse(pageQuery, req.query);
    const where = p.q ? { OR: [{ name: { contains: p.q, mode: "insensitive" as const } }, { email: { contains: p.q, mode: "insensitive" as const } }] } : {};
    const [rows, total] = await Promise.all([
      prisma.user.findMany({ where, ...pageArgs(p, ["name", "email", "role", "createdAt"]), include: { warehouses: { include: { warehouse: true } }, supplier: true } }),
      prisma.user.count({ where }),
    ]);
    ok(res, rows, 200, pageMeta(p, total));
  }),
);

const userBody = z.object({
  email: z.string().email(),
  name: z.string().min(2).max(100),
  password: z.string().min(10).max(100),
  role: z.enum(roles),
  approvalLimit: z.number().min(0).max(100_000_000).default(0),
  supplierId: z.string().optional(),
  warehouseIds: z.array(z.string()).default([]),
});

usersRouter.post(
  "/",
  ah(async (req, res) => {
    const b = parse(userBody, req.body);
    if (b.role === "SUPPLIER" && !b.supplierId) throw badRequest("Supplier users must be linked to a supplier");
    if (await prisma.user.findUnique({ where: { email: b.email.toLowerCase() } })) throw conflict("DUPLICATE", "Email already registered");
    const u = await prisma.user.create({
      data: {
        email: b.email.toLowerCase(), name: b.name, role: b.role, approvalLimit: b.approvalLimit, supplierId: b.supplierId,
        passwordHash: await bcrypt.hash(b.password, 10),
        warehouses: { create: b.warehouseIds.map((warehouseId) => ({ warehouseId })) },
      },
    });
    await audit(prisma, req, "user.create", "User", u.id, undefined, { email: u.email, role: u.role });
    ok(res, u, 201);
  }),
);

usersRouter.patch(
  "/:id",
  ah(async (req, res) => {
    const b = parse(z.object({ active: z.boolean().optional(), approvalLimit: z.number().min(0).optional(), warehouseIds: z.array(z.string()).optional() }), req.body);
    const before = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!before) throw notFound("User");
    const u = await prisma.$transaction(async (t) => {
      if (b.warehouseIds) {
        await t.userWarehouse.deleteMany({ where: { userId: before.id } });
        await t.userWarehouse.createMany({ data: b.warehouseIds.map((warehouseId) => ({ userId: before.id, warehouseId })) });
      }
      const u = await t.user.update({ where: { id: before.id }, data: { active: b.active, approvalLimit: b.approvalLimit } });
      if (b.active === false) await t.refreshToken.updateMany({ where: { userId: u.id, revokedAt: null }, data: { revokedAt: new Date() } });
      return u;
    });
    await audit(prisma, req, "user.update", "User", u.id, { active: before.active, approvalLimit: before.approvalLimit }, b);
    ok(res, u);
  }),
);

import request from "supertest";
import jwt from "jsonwebtoken";
import { beforeAll, describe, expect, it } from "vitest";
import { app, call, prisma, resetDb } from "./helpers";
import { DEMO_PASSWORD } from "../prisma/seed";

const loginRaw = (email: string, password = DEMO_PASSWORD) => request(app).post("/api/v1/auth/login").send({ email, password });

describe("authentication", () => {
  beforeAll(resetDb);

  it("logs in and returns tokens, role and permissions (no password hash leaked)", async () => {
    const r = await loginRaw("planner@supplysphere.test");
    expect(r.status).toBe(200);
    expect(r.body.data.accessToken).toBeTruthy();
    expect(r.body.data.refreshToken.length).toBeGreaterThan(40);
    expect(r.body.data.user.role).toBe("PRODUCTION_PLANNER");
    expect(r.body.data.user.permissions).toContain("wo:plan");
    expect(r.body.data.user.permissions).not.toContain("po:approve");
    expect(JSON.stringify(r.body)).not.toContain("passwordHash");
  });

  it("rejects wrong password and unknown user with the same generic error", async () => {
    const a = await loginRaw("planner@supplysphere.test", "wrong-password");
    const b = await loginRaw("nobody@supplysphere.test");
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body.error.message).toBe(b.body.error.message);
  });

  it("validates login payload", async () => {
    const r = await request(app).post("/api/v1/auth/login").send({ email: "not-an-email" });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects missing, malformed and expired access tokens", async () => {
    expect((await request(app).get("/api/v1/auth/me")).status).toBe(401);
    expect((await request(app).get("/api/v1/auth/me").set("Authorization", "Bearer garbage")).status).toBe(401);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: "admin@supplysphere.test" } });
    const expired = jwt.sign({ role: "ADMIN" }, "dev-access-secret-change-me", { subject: user.id, expiresIn: -10, issuer: "supplysphere" });
    expect((await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${expired}`)).status).toBe(401);
    const forged = jwt.sign({ role: "ADMIN" }, "attacker-secret", { subject: user.id, issuer: "supplysphere" });
    expect((await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${forged}`)).status).toBe(401);
  });

  it("rotates refresh tokens and revokes the whole family on reuse", async () => {
    const l = await loginRaw("finance@supplysphere.test");
    const rt1 = l.body.data.refreshToken;
    const r1 = await request(app).post("/api/v1/auth/refresh").send({ refreshToken: rt1 });
    expect(r1.status).toBe(200);
    const rt2 = r1.body.data.refreshToken;
    expect(rt2).not.toBe(rt1);
    // Reusing the rotated token = theft signal → 401 and the newer token dies too.
    expect((await request(app).post("/api/v1/auth/refresh").send({ refreshToken: rt1 })).status).toBe(401);
    expect((await request(app).post("/api/v1/auth/refresh").send({ refreshToken: rt2 })).status).toBe(401);
  });

  it("allows a just-rotated token within the grace window (racing tabs) but not after it", async () => {
    const { config } = await import("../src/config");
    config.refreshReuseGraceSeconds = 5;
    try {
      const rt1 = (await loginRaw("planner@supplysphere.test")).body.data.refreshToken;
      const a = await request(app).post("/api/v1/auth/refresh").send({ refreshToken: rt1 });
      const b = await request(app).post("/api/v1/auth/refresh").send({ refreshToken: rt1 }); // second tab, same token
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(b.body.data.refreshToken).not.toBe(a.body.data.refreshToken);
      // after logout, the grace window no longer applies even within the time limit
      const rtX = (await loginRaw("quality@supplysphere.test")).body.data.refreshToken;
      const rx = await request(app).post("/api/v1/auth/refresh").send({ refreshToken: rtX });
      await request(app).post("/api/v1/auth/logout").send({ refreshToken: rx.body.data.refreshToken });
      expect((await request(app).post("/api/v1/auth/refresh").send({ refreshToken: rtX })).status).toBe(401);
      await prisma.refreshToken.updateMany({ where: { revokedAt: { not: null } }, data: { revokedAt: new Date(Date.now() - 60_000) } });
      expect((await request(app).post("/api/v1/auth/refresh").send({ refreshToken: rt1 })).status).toBe(401);
      expect((await request(app).post("/api/v1/auth/refresh").send({ refreshToken: a.body.data.refreshToken })).status).toBe(401); // family revoked
    } finally {
      config.refreshReuseGraceSeconds = 0;
    }
  });

  it("logout revokes the refresh token", async () => {
    const l = await loginRaw("quality@supplysphere.test");
    const rt = l.body.data.refreshToken;
    expect((await request(app).post("/api/v1/auth/logout").send({ refreshToken: rt })).status).toBe(200);
    expect((await request(app).post("/api/v1/auth/refresh").send({ refreshToken: rt })).status).toBe(401);
  });

  it("deactivated users lose access immediately even with a valid access token", async () => {
    const created = await call("admin", "post", "/users", { email: "temp.op@supplysphere.test", name: "Temp Operator", password: "TempPassword#1", role: "WAREHOUSE_OPERATOR", warehouseIds: [] });
    expect(created.status).toBe(201);
    const tok = (await loginRaw("temp.op@supplysphere.test", "TempPassword#1")).body.data.accessToken;
    expect((await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${tok}`)).status).toBe(200);
    expect((await call("admin", "patch", `/users/${created.body.data.id}`, { active: false })).status).toBe(200);
    expect((await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${tok}`)).status).toBe(401);
  });

  it("writes an audit log entry for logins", async () => {
    const n = await prisma.auditLog.count({ where: { action: "auth.login" } });
    expect(n).toBeGreaterThan(0);
  });
});

describe("role-based access control", () => {
  beforeAll(resetDb);

  it.each([
    ["quality", "post", "/suppliers"],
    ["warehouse", "post", "/purchase-orders"],
    ["supplier", "get", "/inventory/balances"],
    ["planner", "post", "/purchase-orders/x/approve"],
    ["procurement", "post", "/quality/batches/x/inspections"],
    ["warehouse", "get", "/analytics/supplier-performance"],
    ["planner", "get", "/audit"],
    ["finance", "get", "/users"],
  ] as const)("%s cannot %s %s (403)", async (who, method, url) => {
    const r = await call(who, method, url, method === "post" ? {} : undefined);
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("FORBIDDEN");
  });

  it("admin-only user management", async () => {
    expect((await call("admin", "get", "/users")).status).toBe(200);
  });
});

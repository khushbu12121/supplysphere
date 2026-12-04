import "dotenv/config";

function req(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing required env var ${name}`);
  return v;
}

const isProd = process.env.NODE_ENV === "production";

export const config = {
  env: process.env.NODE_ENV ?? "development",
  isTest: process.env.NODE_ENV === "test",
  isProd,
  port: Number(process.env.PORT ?? 4000),
  databaseUrl: req("DATABASE_URL"),
  redisUrl: process.env.REDIS_URL ?? "",
  // In production the secrets MUST be provided; dev/test get obviously-fake defaults.
  jwtAccessSecret: isProd ? req("JWT_ACCESS_SECRET") : req("JWT_ACCESS_SECRET", "dev-access-secret-change-me"),
  accessTtlSeconds: Number(process.env.ACCESS_TOKEN_TTL ?? 900),
  refreshReuseGraceSeconds: Number(process.env.REFRESH_REUSE_GRACE_SECONDS ?? (process.env.NODE_ENV === "test" ? 0 : 10)),
  refreshTtlDays: Number(process.env.REFRESH_TOKEN_TTL_DAYS ?? 7),
  planningUrl: process.env.PLANNING_SERVICE_URL ?? "http://localhost:8000",
  planningTimeoutMs: Number(process.env.PLANNING_TIMEOUT_MS ?? 5000),
  webhookSecret: isProd ? req("SHIPPING_WEBHOOK_SECRET") : req("SHIPPING_WEBHOOK_SECRET", "dev-webhook-secret"),
  corsOrigins: (process.env.CORS_ORIGINS ?? "http://localhost:3000").split(","),
  loginRateLimit: Number(process.env.LOGIN_RATE_LIMIT ?? 20),
  adjustmentApprovalThreshold: Number(process.env.ADJUSTMENT_APPROVAL_THRESHOLD ?? 100),
  // Simulated failure rate for the mock supplier/shipping adapters (0..1). Tests set 0.
  mockFailureRate: Number(process.env.MOCK_FAILURE_RATE ?? 0),
};

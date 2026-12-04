import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import pinoHttp from "pino-http";
import swaggerUi from "swagger-ui-express";
import YAML from "yaml";
import { config } from "./config";
import { errorHandler } from "./lib/http";
import { logger, metrics } from "./lib/logger";
import { authRouter, usersRouter } from "./modules/auth";
import { bomRouter } from "./modules/bom";
import { dashboardRouter } from "./modules/dashboard";
import { dispatchRouter } from "./modules/dispatch";
import { integrationsRouter, webhookRouter } from "./modules/integrations";
import { inventoryRouter } from "./modules/inventory";
import { masterRouter } from "./modules/masterdata";
import { auditRouter, healthRouter, opsRouter } from "./modules/ops";
import { analyticsRouter, planningRouter } from "./modules/planning";
import { batchesRouter, productionRouter } from "./modules/production";
import { purchasingRouter, receiptsRouter } from "./modules/purchasing";
import { qualityRouter } from "./modules/quality";
import { suppliersRouter } from "./modules/suppliers";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cors({ origin: config.corsOrigins, credentials: true }));

  // Correlation ID: honour an incoming X-Request-Id or mint one; echo it back.
  app.use((req, res, next) => {
    const incoming = req.header("x-request-id");
    req.id = incoming && /^[\w\-.]{6,80}$/.test(incoming) ? incoming : randomUUID();
    res.setHeader("x-request-id", req.id);
    const t0 = process.hrtime.bigint();
    res.on("finish", () => metrics.observe(req.route ? `${req.baseUrl}${req.route.path}` : "unmatched", res.statusCode, Number(process.hrtime.bigint() - t0) / 1e6));
    next();
  });
  app.use(pinoHttp({ logger, genReqId: (req) => (req as express.Request).id, autoLogging: { ignore: (req) => req.url === "/health" } }));

  app.use(healthRouter);
  // Webhooks need the raw body for signature verification → mounted before the JSON parser.
  app.use("/api/v1/integrations/webhooks", webhookRouter);
  app.use(express.json({ limit: "1mb" }));

  const v1 = express.Router();
  v1.use("/auth", authRouter);
  v1.use("/users", usersRouter);
  v1.use("/dashboard", dashboardRouter);
  v1.use("/master", masterRouter);
  v1.use("/suppliers", suppliersRouter);
  v1.use("/purchase-orders", purchasingRouter);
  v1.use("/goods-receipts", receiptsRouter);
  v1.use("/inventory", inventoryRouter);
  v1.use("/boms", bomRouter);
  v1.use("/work-orders", productionRouter);
  v1.use("/batches", batchesRouter);
  v1.use("/quality", qualityRouter);
  v1.use("/dispatch", dispatchRouter);
  v1.use("/planning", planningRouter);
  v1.use("/analytics", analyticsRouter);
  v1.use("/integrations", integrationsRouter);
  v1.use("/ops", opsRouter);
  v1.use("/audit", auditRouter);
  app.use("/api/v1", v1);

  // src/ (dev) and dist/src/ (compiled) both resolve to <repo>/docs/openapi.yaml
  const specPath = [path.join(__dirname, "..", "..", "..", "docs", "openapi.yaml"), path.join(__dirname, "..", "..", "..", "..", "docs", "openapi.yaml")].find((p) => existsSync(p)) ?? "openapi.yaml";
  try {
    const spec = YAML.parse(readFileSync(specPath, "utf8"));
    app.get("/api/openapi.json", (_req, res) => res.json(spec));
    app.use("/api/docs", swaggerUi.serve, swaggerUi.setup(spec, { customSiteTitle: "SupplySphere API" }));
  } catch {
    logger.warn({ specPath }, "OpenAPI spec not found; /api/docs disabled");
  }

  app.use((req, res) => res.status(404).json({ error: { code: "NOT_FOUND", message: `No route ${req.method} ${req.path}`, requestId: req.id } }));
  app.use(errorHandler);
  return app;
}

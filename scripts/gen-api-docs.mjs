#!/usr/bin/env node
/**
 * Generates docs/openapi.yaml and docs/postman/SupplySphere.postman_collection.json
 * from one route table, so the spec and the collection never drift apart.
 * apps/api/tests/contract.test.ts fails if an Express route is missing here.
 *   node scripts/gen-api-docs.mjs
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "../apps/api/node_modules/yaml/dist/index.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ref = (n) => ({ $ref: `#/components/schemas/${n}` });
const str = { type: "string" };
const num = { type: "number" };
const int = { type: "integer" };
const date = { type: "string", format: "date-time" };
const obj = (properties, required = Object.keys(properties)) => ({ type: "object", required, properties });

const schemas = {
  Error: obj({ error: obj({ code: { type: "string", example: "INSUFFICIENT_MATERIAL" }, message: str, details: {}, requestId: str }, ["code", "message"]) }),
  PageMeta: obj({ page: int, pageSize: int, total: int, totalPages: int }),
  LoginRequest: obj({ email: { type: "string", format: "email", example: "planner@supplysphere.test" }, password: { type: "string", example: "SupplySphere@2026" } }),
  TokenPair: obj({ accessToken: str, refreshToken: str, expiresIn: int }),
  RefreshRequest: obj({ refreshToken: str }),
  UserCreate: obj({ email: str, name: str, password: { type: "string", minLength: 10 }, role: { type: "string", enum: ["ADMIN", "PROCUREMENT_OFFICER", "SUPPLIER", "WAREHOUSE_OPERATOR", "PRODUCTION_PLANNER", "QUALITY_INSPECTOR", "FINANCE_OFFICER"] }, approvalLimit: num, supplierId: str, warehouseIds: { type: "array", items: str } }, ["email", "name", "password", "role"]),
  ItemCreate: obj({ sku: { type: "string", example: "RM-GASKET-01" }, name: str, type: { type: "string", enum: ["RAW", "SEMI_FINISHED", "FINISHED"] }, unitCode: { type: "string", example: "EA" }, barcode: str, standardCost: num, reorderPoint: num, safetyStock: num, leadTimeDays: int }, ["sku", "name", "type", "unitCode"]),
  SupplierCreate: obj({ code: { type: "string", pattern: "^SUP-[A-Z0-9]{2,10}$", example: "SUP-ACME" }, name: str, email: str, phone: str, country: { type: "string", example: "IN" }, leadTimeDays: int, paymentTerms: { type: "string", enum: ["NET15", "NET30", "NET45", "NET60", "PREPAID"] }, apiEndpoint: str }, ["code", "name", "email"]),
  PurchaseOrderCreate: obj({ supplierId: str, warehouseId: str, expectedDate: date, notes: str, lines: { type: "array", minItems: 1, items: obj({ itemId: str, qtyOrdered: { type: "number", exclusiveMinimum: 0 }, unitPrice: { type: "number", minimum: 0 } }) } }, ["supplierId", "warehouseId", "expectedDate", "lines"]),
  Acknowledge: obj({ promisedDate: date }),
  Reason: obj({ reason: { type: "string", minLength: 3 } }),
  GoodsReceiptCreate: obj({ deliveryNote: { type: "string", description: "Supplier delivery note; unique per PO (duplicate receipt guard)" }, lines: { type: "array", items: obj({ poLineId: str, qtyReceived: num, qtyRejected: num, lotNumber: str, binCode: str }, ["poLineId", "qtyReceived"]) } }),
  AdjustmentCreate: obj({ itemId: str, warehouseId: str, qtyDelta: { type: "number", description: "non-zero; |delta| > threshold requires ADMIN" }, reasonCode: { type: "string", enum: ["CYCLE_COUNT", "DAMAGE", "EXPIRY", "FOUND", "CORRECTION"] }, note: { type: "string", minLength: 5 } }),
  BomCreate: obj({ productItemId: str, outputQty: num, notes: str, lines: { type: "array", items: obj({ componentItemId: str, qty: num, unitCode: str, scrapPct: num }, ["componentItemId", "qty", "unitCode"]) } }, ["productItemId", "lines"]),
  WorkOrderCreate: obj({ productItemId: str, bomId: str, warehouseId: str, workCenterId: str, qtyPlanned: num, dueDate: date, priority: { type: "integer", minimum: 1, maximum: 5 } }, ["productItemId", "warehouseId", "qtyPlanned", "dueDate"]),
  OutputCreate: obj({ qtyGood: num, qtyScrap: num, batchNumber: str }, ["qtyGood"]),
  InspectionCreate: obj({ result: { type: "string", enum: ["PASS", "FAIL", "HOLD", "RELEASE"] }, sampleSize: int, defects: int, notes: { type: "string", description: "required (≥5 chars) for FAIL and HOLD" } }, ["result"]),
  DispatchCreate: obj({ customerName: str, shipToAddress: str, warehouseId: str, requestedDate: date, lines: { type: "array", items: obj({ batchId: str, qty: num }) } }),
  ShipRequest: obj({ carrier: { type: "string", enum: ["SANDBOX-EXPRESS", "SANDBOX-FREIGHT"] } }, []),
  MrpRunRequest: obj({ horizonDays: int, demands: { type: "array", items: obj({ itemId: str, qty: num, dueDate: { type: "string", format: "date" } }) } }, []),
  ShippingWebhook: obj({ eventId: str, type: { type: "string", enum: ["shipment.delivered", "shipment.in_transit"] }, trackingNumber: str, occurredAt: date }),
  UserPatch: obj({ active: { type: "boolean" }, approvalLimit: num, warehouseIds: { type: "array", items: str } }, []),
};

const P = (name, desc = "", inq = "query", schema = str) => ({ name, in: inq, required: inq === "path", description: desc, schema });
const paging = [P("page", "", "query", int), P("pageSize", "max 200", "query", int), P("q", "search"), P("sort"), P("order", "asc|desc")];
const id = [P("id", "", "path")];

// [method, path, tag, summary, roles/permission, bodySchema, params, extra]
const R = [
  ["post", "/auth/login", "Auth", "Sign in; returns access + refresh token", "public (rate limited)", "LoginRequest"],
  ["post", "/auth/refresh", "Auth", "Rotate refresh token (reuse of an old token revokes the session family)", "public", "RefreshRequest"],
  ["post", "/auth/logout", "Auth", "Revoke the refresh-token family", "public", "RefreshRequest"],
  ["get", "/auth/me", "Auth", "Current user, scope and permissions", "any"],
  ["get", "/users", "Users", "List users", "user:manage", null, paging],
  ["post", "/users", "Users", "Create user with role, approval limit and warehouse scope", "user:manage", "UserCreate"],
  ["patch", "/users/{id}", "Users", "Activate/deactivate, change limit or warehouses", "user:manage", "UserPatch", id],
  ["get", "/dashboard", "Dashboard", "Role-shaped KPIs, charts and work lists", "any"],
  ["get", "/master/plants", "Master data", "Plants with warehouses and work centers", "any"],
  ["get", "/master/warehouses", "Master data", "Warehouses in the caller's scope", "any"],
  ["get", "/master/units", "Master data", "Units and conversions", "any"],
  ["get", "/master/work-centers", "Master data", "Work centers with capacity", "any"],
  ["get", "/master/items", "Master data", "Items with on-hand totals", "any", null, [...paging, P("type")]],
  ["post", "/master/items", "Master data", "Create item", "item:write", "ItemCreate"],
  ["patch", "/master/items/{id}", "Master data", "Update item planning parameters", "item:write", "ItemCreate", id],
  ["get", "/master/scan/{code}", "Integrations", "Resolve a scanned barcode/QR: item, lot, batch or PO", "any", null, [P("code", "", "path")]],
  ["get", "/suppliers", "Suppliers", "List suppliers with performance (suppliers see only themselves)", "supplier:read", null, [...paging, P("status")]],
  ["post", "/suppliers", "Suppliers", "Create supplier", "supplier:write", "SupplierCreate"],
  ["get", "/suppliers/{id}", "Suppliers", "Supplier detail and recent POs", "supplier:read", null, id],
  ["patch", "/suppliers/{id}", "Suppliers", "Update supplier / change status (ACTIVE, ON_HOLD, BLOCKED)", "supplier:write", "SupplierCreate", id],
  ["get", "/suppliers/{id}/quote/{sku}", "Integrations", "Price/lead-time quote from the supplier API (SANDBOX MOCK)", "supplier:read", null, [...id, P("sku", "", "path")]],
  ["get", "/purchase-orders", "Purchasing", "List POs (scoped by warehouse; suppliers see their own sent POs)", "po:read", null, [...paging, P("status", "comma separated"), P("supplierId")]],
  ["post", "/purchase-orders", "Purchasing", "Create multi-line PO in DRAFT", "po:write", "PurchaseOrderCreate"],
  ["get", "/purchase-orders/{id}", "Purchasing", "PO with lines and receipts", "po:read", null, id],
  ["post", "/purchase-orders/{id}/submit", "Purchasing", "DRAFT → PENDING_APPROVAL", "po:write", null, id],
  ["post", "/purchase-orders/{id}/approve", "Purchasing", "Approve within approver's limit; creator cannot approve (SoD)", "po:approve", null, id],
  ["post", "/purchase-orders/{id}/reject", "Purchasing", "Return to DRAFT with reason", "po:approve", "Reason", id],
  ["post", "/purchase-orders/{id}/send", "Purchasing", "APPROVED → SENT; transmits via retry-safe job (mock supplier API)", "po:write", null, id],
  ["post", "/purchase-orders/{id}/acknowledge", "Purchasing", "Supplier confirms promised date", "po:acknowledge", "Acknowledge", id],
  ["post", "/purchase-orders/{id}/cancel", "Purchasing", "Cancel (only without receipts)", "po:write", null, id],
  ["post", "/purchase-orders/{id}/close", "Purchasing", "Close / short-close", "po:write", null, id],
  ["post", "/purchase-orders/{id}/receipts", "Goods receipt", "Post goods receipt → lots + ledger; duplicate delivery note → 409 DUPLICATE_RECEIPT; over-receipt → 422", "receipt:write", "GoodsReceiptCreate", id, { idempotent: true }],
  ["get", "/goods-receipts", "Goods receipt", "List goods receipts", "po:read", null, paging],
  ["get", "/inventory/balances", "Inventory", "Stock balances (on hand, reserved, available, value)", "inventory:read", null, [...paging, P("warehouseId"), P("type"), P("belowReorder")]],
  ["get", "/inventory/ledger", "Inventory", "Append-only stock ledger", "inventory:read", null, [...paging, P("itemId"), P("warehouseId"), P("type"), P("refId")]],
  ["get", "/inventory/lots", "Inventory", "Lots (FIFO order) with age", "inventory:read", null, [...paging, P("itemId"), P("status"), P("includeEmpty")]],
  ["post", "/inventory/adjustments", "Inventory", "Reasoned, audited stock adjustment (threshold requires ADMIN)", "inventory:adjust", "AdjustmentCreate"],
  ["get", "/inventory/reconcile", "Inventory", "Balance vs Σ ledger vs Σ lots for every item/warehouse", "inventory:read", null, [P("itemId")]],
  ["get", "/inventory/lots/{id}/trace", "Inventory", "Forward trace: lot → batches → dispatches", "inventory:read", null, id],
  ["get", "/boms", "BOM", "List BOM versions", "inventory:read", null, [P("productItemId")]],
  ["post", "/boms", "BOM", "Create next BOM version (validated: units, cycles, self-reference, cost anomaly)", "bom:write", "BomCreate"],
  ["get", "/boms/{id}", "BOM", "BOM with validation issues", "inventory:read", null, id],
  ["get", "/boms/{id}/explode", "BOM", "Requirement explosion incl. scrap and unit conversion", "inventory:read", null, [...id, P("qty", "", "query", num)]],
  ["post", "/boms/{id}/activate", "BOM", "Activate version (previous active → OBSOLETE)", "bom:write", null, id],
  ["post", "/boms/{id}/obsolete", "BOM", "Obsolete version (refused while open WOs use it)", "bom:write", null, id],
  ["get", "/work-orders", "Production", "List work orders", "inventory:read", null, [...paging, P("status")]],
  ["post", "/work-orders", "Production", "Plan work order against active BOM", "wo:plan", "WorkOrderCreate"],
  ["get", "/work-orders/queue", "Production", "Queue/backlog per work center", "inventory:read"],
  ["get", "/work-orders/{id}", "Production", "Work order with availability, reservations, batches", "inventory:read", null, id],
  ["post", "/work-orders/{id}/reserve", "Production", "All-or-nothing, concurrency-safe material reservation (409 INSUFFICIENT_MATERIAL)", "wo:plan", null, id],
  ["post", "/work-orders/{id}/unreserve", "Production", "Return reservations, back to PLANNED", "wo:plan", null, id],
  ["post", "/work-orders/{id}/release", "Production", "MATERIALS_RESERVED → RELEASED", "wo:plan", null, id],
  ["post", "/work-orders/{id}/start", "Production", "RELEASED → IN_PROGRESS", "wo:execute", null, id],
  ["post", "/work-orders/{id}/output", "Production", "Record batch: FIFO backflush from reservation, finished lot in QUARANTINE", "wo:execute", "OutputCreate", id],
  ["post", "/work-orders/{id}/complete", "Production", "IN_PROGRESS → COMPLETED, releases unconsumed reservation", "wo:execute", null, id],
  ["post", "/work-orders/{id}/close", "Production", "COMPLETED → CLOSED", "wo:plan", null, id],
  ["post", "/work-orders/{id}/cancel", "Production", "Cancel and release reservations", "wo:plan", null, id],
  ["post", "/work-orders/{id}/fail", "Production", "Mark FAILED with reason; releases reservations", "wo:execute", "Reason", id],
  ["post", "/work-orders/{id}/recover", "Production", "Re-plan remaining qty of a FAILED work order", "wo:plan", null, id],
  ["get", "/batches", "Production", "Production batches", "inventory:read", null, [...paging, P("status")]],
  ["get", "/batches/{id}/trace", "Production", "Batch genealogy: supplier → PO → GRN → lot → batch → customer", "inventory:read", null, id],
  ["get", "/quality/inspections", "Quality", "Recent inspections", "inventory:read"],
  ["post", "/quality/batches/{id}/inspections", "Quality", "PASS / FAIL / HOLD / RELEASE (state machine enforced)", "quality:inspect", "InspectionCreate", id],
  ["post", "/quality/batches/{id}/scrap", "Quality", "Scrap a REJECTED batch (SCRAP ledger entry)", "quality:inspect", null, id],
  ["get", "/dispatch", "Dispatch", "List dispatch orders", "inventory:read", null, [...paging, P("status")]],
  ["post", "/dispatch", "Dispatch", "Create dispatch order", "dispatch:write", "DispatchCreate", [], { idempotent: true }],
  ["get", "/dispatch/available-stock", "Dispatch", "Released batches with unallocated quantity", "inventory:read"],
  ["get", "/dispatch/{id}", "Dispatch", "Dispatch detail", "inventory:read", null, id],
  ["post", "/dispatch/{id}/allocate", "Dispatch", "Allocate (409 QUALITY_HOLD unless batch RELEASED)", "dispatch:write", null, id],
  ["post", "/dispatch/{id}/ship", "Dispatch", "Ship: carrier label (SANDBOX MOCK, idempotent) + stock issue", "dispatch:write", "ShipRequest", id],
  ["post", "/dispatch/{id}/deliver", "Dispatch", "Mark delivered", "dispatch:write", null, id],
  ["post", "/dispatch/{id}/cancel", "Dispatch", "Cancel and release allocation", "dispatch:write", null, id],
  ["get", "/dispatch/{id}/tracking", "Dispatch", "Shipment tracking (simulated)", "inventory:read", null, id],
  ["post", "/planning/mrp", "Planning", "Run MRP over live data (computed by FastAPI service)", "planning:run", "MrpRunRequest"],
  ["get", "/planning/shortages", "Planning", "Material shortage report for open work orders", "planning:run"],
  ["get", "/planning/reorder-points", "Planning", "Reorder point, safety stock, EOQ", "planning:run", null, [P("serviceLevel", "", "query", num)]],
  ["get", "/planning/forecast/{itemId}", "Planning", "Demand forecast baseline with back-test", "planning:run", null, [P("itemId", "", "path"), P("periods", "", "query", int), P("method")]],
  ["get", "/planning/capacity", "Planning", "Finite capacity load per work center", "planning:run", null, [P("horizonDays", "", "query", int)]],
  ["get", "/analytics/supplier-performance", "Analytics", "Supplier scorecard", "analytics:read"],
  ["get", "/analytics/inventory-aging", "Analytics", "Inventory aging buckets and slow movers", "analytics:read"],
  ["get", "/analytics/production-yield", "Analytics", "Yield and first-pass yield", "analytics:read", null, [P("days", "", "query", int)]],
  ["get", "/analytics/order-fulfilment", "Analytics", "On-time ship, OTIF, backlog", "analytics:read", null, [P("days", "", "query", int)]],
  ["get", "/analytics/downtime", "Analytics", "Downtime Pareto, availability, MTTR/MTBF", "analytics:read", null, [P("days", "", "query", int)]],
  ["post", "/integrations/import/{entity}", "Integrations", "CSV import (items|suppliers), all-or-nothing, ?dryRun=true; body text/csv", "integration:write", "csv", [P("entity", "items|suppliers", "path"), P("dryRun")]],
  ["get", "/integrations/export/{entity}", "Integrations", "CSV export (items|suppliers|stock|ledger)", "inventory:read", null, [P("entity", "", "path")]],
  ["get", "/integrations/edi/purchase-orders/{id}", "Integrations", "PO as 850-style EDI segments (simplified, not certified X12)", "po:read", null, id],
  ["post", "/integrations/edi/asn", "Integrations", "Import 856-style ASN as a goods receipt; body text/plain", "receipt:write", "edi"],
  ["post", "/integrations/supplier/purchase-orders/{id}/transmit", "Integrations", "Re-transmit PO to supplier API (deduplicated job)", "po:write", null, id],
  ["get", "/integrations/events", "Integrations", "Received integration events (webhooks)", "integration:write"],
  ["post", "/integrations/webhooks/shipping", "Integrations", "Carrier webhook — HMAC-SHA256 in X-Signature, deduplicated by eventId", "public (signed)", "ShippingWebhook"],
  ["get", "/ops/jobs", "Operations", "Background jobs (durable records)", "integration:write", null, [...paging, P("status")]],
  ["post", "/ops/jobs/{id}/retry", "Operations", "Controlled retry of a FAILED job", "ops:manage", null, id],
  ["get", "/ops/incidents", "Operations", "Incident detectors with evidence (Assessment 15)", "inventory:read"],
  ["get", "/audit", "Operations", "Append-only audit log", "audit:read", null, [...paging, P("entityType"), P("entityId"), P("action", "prefix")]],
];

export const ROUTES = R.map(([m, p]) => `${m.toUpperCase()} ${p}`);

const paths = {};
for (const [method, p, tag, summary, perm, body, params = [], extra = {}] of R) {
  const op = {
    tags: [tag],
    summary,
    description: `Authorization: **${perm}**${extra.idempotent ? ". Supports `Idempotency-Key` header: retries replay the first response." : ""}`,
    operationId: `${method}_${p.replace(/[{}]/g, "").replace(/[\/\-]/g, "_")}`,
    parameters: [...params, ...(extra.idempotent ? [{ name: "Idempotency-Key", in: "header", schema: str }] : [])],
    responses: {
      [method === "post" && /\/(users|suppliers|purchase-orders|master\/items|boms|work-orders|dispatch)$|receipts$|inspections$|adjustments$|\/output$|\/recover$|edi\/asn$/.test(p) ? "201" : "200"]: { description: "OK — `{ data, meta? }`" },
      400: { description: "Validation error", content: { "application/json": { schema: ref("Error") } } },
      401: { description: "Not authenticated" },
      403: { description: "Role or warehouse scope does not allow this" },
      404: { description: "Not found" },
      409: { description: "Invalid state transition, duplicate, or insufficient stock", content: { "application/json": { schema: ref("Error") } } },
      422: { description: "Business rule violated", content: { "application/json": { schema: ref("Error") } } },
    },
  };
  if (perm.startsWith("public")) op.security = [];
  if (body === "csv") op.requestBody = { required: true, content: { "text/csv": { schema: str, example: "sku,name,type,unitCode,standardCost\nRM-NEW-1,New part,RAW,EA,10\n" } } };
  else if (body === "edi") op.requestBody = { required: true, content: { "text/plain": { schema: str, example: "BSN*ASN-1001*PO-000113~\nLIN*1*RM-ALU-TUBE*QTY*100*LOT*HEAT-1~\nSE*3~" } } };
  else if (body) op.requestBody = { required: true, content: { "application/json": { schema: ref(body) } } };
  if (!op.parameters.length) delete op.parameters;
  (paths[p] ??= {})[method] = op;
}

const spec = {
  openapi: "3.0.3",
  info: {
    title: "SupplySphere API",
    version: "1.0.0",
    description:
      "Procurement, warehouse, production planning and quality management.\n\n" +
      "* Base path `/api/v1`; JSON responses are `{ data, meta? }`, errors `{ error: { code, message, details, requestId } }`.\n" +
      "* Every response carries `X-Request-Id` (send your own to correlate logs).\n" +
      "* Auth: `Authorization: Bearer <accessToken>` from `/auth/login`; rotate with `/auth/refresh`.\n" +
      "* Lists accept `page`, `pageSize` (≤200), `q`, `sort`, `order`.\n" +
      "* Supplier API, carrier and EDI formats are **sandbox mocks**.\n" +
      "* Planning/analytics endpoints are computed by the FastAPI service (its own OpenAPI at `:8000/docs`).",
  },
  servers: [{ url: "/api/v1", description: "Same origin" }, { url: "http://localhost:4000/api/v1", description: "Local API" }],
  security: [{ bearer: [] }],
  tags: [...new Set(R.map((r) => r[2]))].map((name) => ({ name })),
  paths,
  components: { securitySchemes: { bearer: { type: "http", scheme: "bearer", bearerFormat: "JWT" } }, schemas },
};

mkdirSync(path.join(root, "docs", "postman"), { recursive: true });
writeFileSync(path.join(root, "docs", "openapi.yaml"), "# GENERATED by scripts/gen-api-docs.mjs — edit the route table there.\n" + YAML.stringify(spec, { lineWidth: 0, aliasDuplicateObjects: false }));
writeFileSync(path.join(root, "docs", "api-routes.json"), JSON.stringify(ROUTES, null, 2) + "\n");

// ---------------------------------------------------------------- Postman
const examples = {
  LoginRequest: { email: "{{email}}", password: "{{password}}" },
  RefreshRequest: { refreshToken: "{{refreshToken}}" },
  PurchaseOrderCreate: { supplierId: "{{supplierId}}", warehouseId: "{{warehouseId}}", expectedDate: "2027-01-15T00:00:00.000Z", lines: [{ itemId: "{{itemId}}", qtyOrdered: 100, unitPrice: 300 }] },
  GoodsReceiptCreate: { deliveryNote: "DN-POSTMAN-001", lines: [{ poLineId: "{{poLineId}}", qtyReceived: 50, qtyRejected: 0, lotNumber: "HEAT-PM-1" }] },
  WorkOrderCreate: { productItemId: "{{productItemId}}", warehouseId: "{{warehouseId}}", qtyPlanned: 5, dueDate: "2027-01-10T00:00:00.000Z", priority: 2 },
  OutputCreate: { qtyGood: 2, qtyScrap: 0 },
  InspectionCreate: { result: "PASS", sampleSize: 5, defects: 0 },
  AdjustmentCreate: { itemId: "{{itemId}}", warehouseId: "{{warehouseId}}", qtyDelta: -2, reasonCode: "DAMAGE", note: "Damaged in handling" },
  MrpRunRequest: { horizonDays: 60 },
  Reason: { reason: "Machine breakdown on line 2" },
  ShipRequest: { carrier: "SANDBOX-EXPRESS" },
  Acknowledge: { promisedDate: "2027-01-20T00:00:00.000Z" },
};
const folders = {};
for (const [method, p, tag, summary, , body] of R) {
  const url = "{{baseUrl}}" + p.replace(/\{(\w+)\}/g, "{{$1}}");
  const item = {
    name: summary.length > 70 ? summary.slice(0, 67) + "…" : summary,
    request: {
      method: method.toUpperCase(),
      header: body === "csv" ? [{ key: "Content-Type", value: "text/csv" }] : body === "edi" ? [{ key: "Content-Type", value: "text/plain" }] : [{ key: "Content-Type", value: "application/json" }],
      url: { raw: url, host: ["{{baseUrl}}"], path: p.replace(/\{(\w+)\}/g, "{{$1}}").split("/").filter(Boolean) },
      ...(body ? { body: { mode: "raw", raw: body === "csv" ? "sku,name,type,unitCode,standardCost\nRM-PM-1,Postman part,RAW,EA,10\n" : body === "edi" ? "BSN*ASN-PM-1*{{poNumber}}~\nLIN*1*RM-ALU-TUBE*QTY*10~\nSE*3~" : JSON.stringify(examples[body] ?? {}, null, 2) } } : {}),
    },
  };
  if (p === "/auth/login") {
    item.event = [{ listen: "test", script: { exec: ["const d = pm.response.json().data;", "pm.collectionVariables.set('accessToken', d.accessToken);", "pm.collectionVariables.set('refreshToken', d.refreshToken);", "pm.test('signed in', () => pm.response.to.have.status(200));"] } }];
    item.request.auth = { type: "noauth" };
  }
  (folders[tag] ??= []).push(item);
}
const collection = {
  info: { name: "SupplySphere API", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json", description: "Run Auth › Sign in first (sets {{accessToken}}). Fill ids from list responses. Demo password: SupplySphere@2026 (synthetic seed users)." },
  auth: { type: "bearer", bearer: [{ key: "token", value: "{{accessToken}}", type: "string" }] },
  variable: [
    { key: "baseUrl", value: "http://localhost:4000/api/v1" }, { key: "email", value: "admin@supplysphere.test" }, { key: "password", value: "SupplySphere@2026" },
    { key: "accessToken", value: "" }, { key: "refreshToken", value: "" }, ...["id", "supplierId", "warehouseId", "itemId", "poLineId", "productItemId", "poNumber", "entity", "code", "sku", "itemId"].filter((v, i, a) => a.indexOf(v) === i).map((key) => ({ key, value: "" })),
  ],
  item: Object.entries(folders).map(([name, item]) => ({ name, item })),
};
writeFileSync(path.join(root, "docs", "postman", "SupplySphere.postman_collection.json"), JSON.stringify(collection, null, 2) + "\n");
console.log(`openapi: ${R.length} operations, ${Object.keys(paths).length} paths; postman: ${Object.keys(folders).length} folders`);

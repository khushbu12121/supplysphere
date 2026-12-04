"""SupplySphere Planning & Analytics service (FastAPI).

Bounded responsibility: stateless MRP/planning and operations-analytics computations.
Owns no data — the Express API (system of record) posts the dataset with each call.
"""
from __future__ import annotations

import logging
import time
import uuid

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from . import analytics, planning
from .models import (
    AgingRequest, CapacityRequest, DowntimeRequest, ForecastRequest, FulfilmentRequest, MrpRequest,
    MrpResponse, ReorderRequest, ShortageRequest, SupplierPerfRequest, YieldRequest,
)

logging.basicConfig(level=logging.INFO, format='{"level":"%(levelname)s","service":"planning","msg":"%(message)s"}')
log = logging.getLogger("planning")

app = FastAPI(
    title="SupplySphere Planning & Analytics",
    version="1.0.0",
    description="Stateless MRP, reorder point, forecasting, capacity and operations analytics.",
    telemetry={"logs": False},
)
STARTED = time.time()
COUNTERS: dict[str, int] = {}


@app.middleware("http")
async def request_context(request: Request, call_next):
    rid = request.headers.get("x-request-id") or str(uuid.uuid4())
    t0 = time.perf_counter()
    response = await call_next(request)
    ms = (time.perf_counter() - t0) * 1000
    COUNTERS[request.url.path] = COUNTERS.get(request.url.path, 0) + 1
    response.headers["x-request-id"] = rid
    log.info(f"{request.method} {request.url.path} {response.status_code} {ms:.1f}ms rid={rid}")
    return response


@app.exception_handler(RequestValidationError)
async def validation_handler(_req: Request, exc: RequestValidationError):
    details = [{"loc": ".".join(str(p) for p in e["loc"]), "msg": e["msg"]} for e in exc.errors()]
    return JSONResponse(status_code=422, content={"error": {"code": "VALIDATION_ERROR", "message": "Invalid planning input", "details": details}, "detail": details})


@app.exception_handler(planning.PlanningError)
async def planning_handler(_req: Request, exc: planning.PlanningError):
    return JSONResponse(status_code=422, content={"error": {"code": "PLANNING_ERROR", "message": str(exc)}, "detail": str(exc)})


@app.exception_handler(Exception)
async def unhandled(_req: Request, exc: Exception):
    log.error(f"unhandled error: {exc!r}")
    return JSONResponse(status_code=500, content={"error": {"code": "INTERNAL_ERROR", "message": "Planning computation failed"}})


@app.get("/health")
def health():
    return {"status": "ok", "service": "planning", "uptime_s": round(time.time() - STARTED, 1)}


@app.get("/metrics")
def metrics():
    return {"requests": COUNTERS}


# ------------------------------------------------------------------ planning
@app.post("/v1/mrp", response_model=MrpResponse)
def mrp(req: MrpRequest):
    return planning.run_mrp(req)


@app.post("/v1/reorder-points")
def reorder(req: ReorderRequest):
    return planning.reorder_points(req)


@app.post("/v1/forecast")
def forecast(req: ForecastRequest):
    return planning.forecast(req)


@app.post("/v1/capacity")
def capacity(req: CapacityRequest):
    return planning.capacity_plan(req)


@app.post("/v1/shortages")
def shortages(req: ShortageRequest):
    return planning.shortage_report(req)


# ------------------------------------------------------------------ analytics
@app.post("/v1/analytics/supplier-performance")
def supplier_performance(req: SupplierPerfRequest):
    return analytics.supplier_performance(req)


@app.post("/v1/analytics/inventory-aging")
def inventory_aging(req: AgingRequest):
    return analytics.inventory_aging(req)


@app.post("/v1/analytics/production-yield")
def production_yield(req: YieldRequest):
    return analytics.production_yield(req)


@app.post("/v1/analytics/order-fulfilment")
def order_fulfilment(req: FulfilmentRequest):
    return analytics.order_fulfilment(req)


@app.post("/v1/analytics/downtime")
def downtime(req: DowntimeRequest):
    return analytics.downtime_report(req)

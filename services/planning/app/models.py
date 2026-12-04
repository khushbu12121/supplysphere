"""Pydantic contracts for the planning & analytics service.

The service is stateless: every request carries the dataset it computes over
(supplied by the Express API, which owns the PostgreSQL system of record).
"""
from __future__ import annotations

from datetime import date, datetime
from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


# ----------------------------------------------------------------------------- MRP
class MrpItem(Strict):
    id: str
    sku: str
    type: Literal["RAW", "SEMI_FINISHED", "FINISHED"]
    unit: str = "EA"
    lead_time_days: int = Field(ge=0, le=365)
    safety_stock: float = Field(ge=0, default=0)
    available: float = Field(description="on hand minus reserved, in stock unit")
    min_order_qty: float = Field(ge=0, default=0)
    lot_multiple: float = Field(ge=0, default=0)


class BomComponent(Strict):
    component_id: str
    qty_per_output: float = Field(gt=0, description="already converted into the component's stock unit")
    scrap_pct: float = Field(ge=0, lt=100, default=0)


class MrpBom(Strict):
    product_id: str
    output_qty: float = Field(gt=0, default=1)
    components: list[BomComponent] = Field(min_length=1)


class TimedQty(Strict):
    item_id: str
    qty: float = Field(gt=0)
    due_date: date
    reference: Optional[str] = None


class MrpRequest(Strict):
    as_of: date
    horizon_days: int = Field(ge=1, le=365, default=60)
    items: list[MrpItem] = Field(min_length=1)
    boms: list[MrpBom] = []
    demands: list[TimedQty] = []
    scheduled_receipts: list[TimedQty] = []

    @model_validator(mode="after")
    def _refs(self):
        ids = {i.id for i in self.items}
        if len(ids) != len(self.items):
            raise ValueError("duplicate item ids")
        for b in self.boms:
            if b.product_id not in ids:
                raise ValueError(f"BOM product {b.product_id} not in items")
            for c in b.components:
                if c.component_id not in ids:
                    raise ValueError(f"BOM component {c.component_id} not in items")
        for d in [*self.demands, *self.scheduled_receipts]:
            if d.item_id not in ids:
                raise ValueError(f"unknown item {d.item_id}")
        return self


class PlannedOrder(BaseModel):
    item_id: str
    sku: str
    action: Literal["BUY", "MAKE"]
    qty: float
    due_date: date
    release_date: date
    past_due: bool
    pegged_to: list[str]


class ItemPlan(BaseModel):
    item_id: str
    sku: str
    low_level_code: int
    available: float
    gross_requirements: float
    scheduled_receipts: float
    net_requirements: float
    planned_order_qty: float
    projected_end: float


class MrpResponse(BaseModel):
    as_of: date
    planned_orders: list[PlannedOrder]
    items: list[ItemPlan]
    shortages: list[ItemPlan]
    summary: dict
    assumptions: list[str]


# ----------------------------------------------------------------------------- reorder / forecast
class DemandPoint(Strict):
    period: date
    qty: float = Field(ge=0)


class ReorderItem(Strict):
    item_id: str
    sku: str
    lead_time_days: int = Field(ge=0, le=365)
    daily_usage: list[float] = Field(min_length=7, description="recent daily consumption, oldest first")
    unit_cost: float = Field(ge=0, default=0)
    available: float = 0


class ReorderRequest(Strict):
    service_level: float = Field(ge=0.5, le=0.999, default=0.95)
    order_cost: float = Field(ge=0, default=500)
    holding_rate: float = Field(gt=0, le=1, default=0.2, description="annual holding cost as fraction of unit cost")
    items: list[ReorderItem] = Field(min_length=1, max_length=5000)


class ForecastRequest(Strict):
    item_id: str
    history: list[DemandPoint] = Field(min_length=4, max_length=240)
    periods: int = Field(ge=1, le=24, default=3)
    method: Literal["auto", "moving_average", "exp_smoothing", "linear_trend"] = "auto"
    alpha: float = Field(gt=0, lt=1, default=0.3)
    window: int = Field(ge=2, le=12, default=3)

    @field_validator("history")
    @classmethod
    def _sorted(cls, v: list[DemandPoint]):
        periods = [p.period for p in v]
        if len(set(periods)) != len(periods):
            raise ValueError("history periods must be unique")
        return sorted(v, key=lambda p: p.period)


# ----------------------------------------------------------------------------- capacity / shortages
class WorkCenterIn(Strict):
    id: str
    code: str
    rate_per_hour: float = Field(gt=0)
    hours_per_day: float = Field(gt=0, le=24)
    efficiency: float = Field(gt=0, le=1, default=0.85)


class CapacityOrder(Strict):
    id: str
    number: str
    work_center_id: str
    remaining_qty: float = Field(ge=0)
    due_date: date
    priority: int = Field(ge=1, le=5, default=3)


class CapacityRequest(Strict):
    as_of: date
    horizon_days: int = Field(ge=1, le=120, default=14)
    work_centers: list[WorkCenterIn] = Field(min_length=1)
    orders: list[CapacityOrder] = []
    downtime_hours: dict[str, float] = Field(default_factory=dict, description="planned downtime hours per work center over horizon")


class Requirement(Strict):
    work_order: str
    item_id: str
    sku: str
    required: float = Field(ge=0)
    reserved: float = Field(ge=0, default=0)
    need_date: date


class StockPosition(Strict):
    item_id: str
    sku: str
    available: float
    on_order: float = 0
    lead_time_days: int = 7


class ShortageRequest(Strict):
    as_of: date
    requirements: list[Requirement]
    stock: list[StockPosition]


# ----------------------------------------------------------------------------- analytics
class Receipt(Strict):
    received_at: datetime
    received: float = Field(ge=0)
    rejected: float = Field(ge=0, default=0)


class SupplierOrder(Strict):
    supplier_id: str
    supplier_name: str
    po_number: str
    order_date: datetime
    expected_date: datetime
    ordered_qty: float = Field(gt=0)
    value: float = Field(ge=0)
    receipts: list[Receipt] = []


class SupplierPerfRequest(Strict):
    as_of: datetime
    orders: list[SupplierOrder]
    grace_days: float = Field(ge=0, le=10, default=0.5)


class LotIn(Strict):
    item_id: str
    sku: str
    qty: float = Field(ge=0)
    unit_cost: float = Field(ge=0, default=0)
    received_at: datetime
    status: str = "AVAILABLE"


class AgingRequest(Strict):
    as_of: datetime
    lots: list[LotIn]
    buckets: list[int] = Field(default=[30, 60, 90], description="upper bounds in days; last bucket is open-ended")
    slow_moving_days: int = 90


class BatchIn(Strict):
    batch_number: str
    work_order: str
    sku: str
    good: float = Field(ge=0)
    scrap: float = Field(ge=0)
    first_result: Optional[Literal["PASS", "FAIL", "HOLD", "RELEASE"]] = None
    final_status: str


class YieldRequest(Strict):
    batches: list[BatchIn]


class FulfilmentOrder(Strict):
    number: str
    created_at: datetime
    requested_date: datetime
    shipped_at: Optional[datetime] = None
    delivered_at: Optional[datetime] = None
    qty: float = Field(ge=0)
    status: str


class FulfilmentRequest(Strict):
    as_of: datetime
    orders: list[FulfilmentOrder]


class DowntimeEventIn(Strict):
    work_center: str
    category: str
    reason: str = ""
    started_at: datetime
    ended_at: Optional[datetime] = None


class DowntimeRequest(Strict):
    period_start: datetime
    period_end: datetime
    scheduled_hours_per_day: dict[str, float]
    events: list[DowntimeEventIn]

    @model_validator(mode="after")
    def _period(self):
        if self.period_end <= self.period_start:
            raise ValueError("period_end must be after period_start")
        return self

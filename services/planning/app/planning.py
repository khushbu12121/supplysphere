"""MRP, reorder points, forecasting, capacity and shortage calculations.

All functions are pure: same input → same output. See docs/PLANNING.md for assumptions.
"""
from __future__ import annotations

import math
from collections import defaultdict
from datetime import date, timedelta
from statistics import mean, pstdev

from .models import (
    CapacityRequest, ForecastRequest, ItemPlan, MrpRequest, MrpResponse, PlannedOrder,
    ReorderRequest, ShortageRequest,
)


class PlanningError(ValueError):
    """Domain-level input problem (e.g. circular BOM) → HTTP 422."""


# ============================================================================ MRP
def low_level_codes(item_ids: list[str], boms: dict[str, list[tuple[str, float]]]) -> dict[str, int]:
    """Deepest level at which each item appears; raises on circular BOMs."""
    llc = {i: 0 for i in item_ids}
    state: dict[str, int] = {}  # 1 = visiting, 2 = done

    def walk(item: str, level: int, path: list[str]):
        if state.get(item) == 1 and item in path:
            raise PlanningError(f"circular BOM: {' -> '.join(path + [item])}")
        llc[item] = max(llc[item], level)
        state[item] = 1
        for comp, _ in boms.get(item, []):
            walk(comp, level + 1, path + [item])
        state[item] = 2

    for i in item_ids:
        walk(i, 0, [])
    return llc


def round_lot(qty: float, moq: float, multiple: float) -> float:
    q = max(qty, moq)
    if multiple > 0:
        q = math.ceil(q / multiple - 1e-9) * multiple
    return round(q, 4)


def run_mrp(req: MrpRequest) -> MrpResponse:
    items = {i.id: i for i in req.items}
    bom_map: dict[str, list[tuple[str, float]]] = {}
    for b in req.boms:
        bom_map[b.product_id] = [(c.component_id, c.qty_per_output / b.output_qty * (1 + c.scrap_pct / 100)) for c in b.components]
    llc = low_level_codes(list(items), bom_map)
    horizon_end = req.as_of + timedelta(days=req.horizon_days)

    gross: dict[str, list[tuple[date, float, str]]] = defaultdict(list)
    for d in req.demands:
        if d.due_date <= horizon_end:
            gross[d.item_id].append((d.due_date, d.qty, d.reference or "demand"))
    receipts: dict[str, list[tuple[date, float]]] = defaultdict(list)
    for r in req.scheduled_receipts:
        receipts[r.item_id].append((r.due_date, r.qty))

    planned: list[PlannedOrder] = []
    plans: list[ItemPlan] = []
    for item_id in sorted(items, key=lambda i: (llc[i], items[i].sku)):
        it = items[item_id]
        # Safety stock is protected: the planner nets against (available - safety stock).
        projected = it.available - it.safety_stock
        events = sorted([(d, 1, q, ref) for d, q, ref in gross[item_id]] + [(d, 0, q, "receipt") for d, q in receipts[item_id]], key=lambda e: (e[0], e[1]))
        g_total = sum(q for _, q, _ in gross[item_id])
        r_total = sum(q for _, q in receipts[item_id])
        planned_qty = 0.0
        for due, kind, qty, ref in events:
            if kind == 0:
                projected += qty
                continue
            projected -= qty
            if projected < -1e-9:
                order_qty = round_lot(-projected, it.min_order_qty, it.lot_multiple)
                release = due - timedelta(days=it.lead_time_days)
                action = "MAKE" if item_id in bom_map else "BUY"
                planned.append(PlannedOrder(item_id=item_id, sku=it.sku, action=action, qty=order_qty, due_date=due, release_date=release, past_due=release < req.as_of, pegged_to=[ref]))
                planned_qty += order_qty
                projected += order_qty
                # Dependent demand for components is due when the parent order is released.
                for comp, per in bom_map.get(item_id, []):
                    gross[comp].append((release, round(order_qty * per, 4), f"{it.sku}@{release.isoformat()}"))
        net = max(0.0, g_total - r_total - (it.available - it.safety_stock))
        plans.append(ItemPlan(item_id=item_id, sku=it.sku, low_level_code=llc[item_id], available=it.available, gross_requirements=round(sum(q for _, q, _ in gross[item_id]), 4), scheduled_receipts=r_total, net_requirements=round(net if g_total else 0, 4), planned_order_qty=round(planned_qty, 4), projected_end=round(projected + it.safety_stock, 4)))

    shortages = [p for p in plans if p.planned_order_qty > 0]
    return MrpResponse(
        as_of=req.as_of,
        planned_orders=sorted(planned, key=lambda p: (p.release_date, p.sku)),
        items=plans,
        shortages=shortages,
        summary={
            "items_planned": len(plans),
            "planned_orders": len(planned),
            "buy_orders": sum(1 for p in planned if p.action == "BUY"),
            "make_orders": sum(1 for p in planned if p.action == "MAKE"),
            "past_due_orders": sum(1 for p in planned if p.past_due),
            "horizon_end": horizon_end.isoformat(),
        },
        assumptions=[
            "Available = on hand − reserved; reserved stock is already committed to work orders.",
            "Safety stock is never planned to be consumed (net against available − safety stock).",
            "Lot-for-lot sizing, raised to minimum order qty and rounded up to the lot multiple.",
            "Release date = due date − item lead time (infinite capacity; see /v1/capacity for loading).",
            "Component demand is due on the parent's release date and includes BOM scrap %.",
            "Scheduled receipts (open PO lines, open work orders) are assumed to arrive on their due date.",
        ],
    )


# ============================================================================ reorder point / EOQ
Z_TABLE = [(0.5, 0.0), (0.8, 0.8416), (0.85, 1.0364), (0.9, 1.2816), (0.95, 1.6449), (0.975, 1.96), (0.98, 2.0537), (0.99, 2.3263), (0.995, 2.5758), (0.999, 3.0902)]


def z_for(service_level: float) -> float:
    for (l0, z0), (l1, z1) in zip(Z_TABLE, Z_TABLE[1:]):
        if l0 <= service_level <= l1:
            return z0 + (z1 - z0) * (service_level - l0) / (l1 - l0)
    return Z_TABLE[-1][1]


def reorder_points(req: ReorderRequest) -> dict:
    z = z_for(req.service_level)
    out = []
    for it in req.items:
        avg = mean(it.daily_usage)
        sd = pstdev(it.daily_usage)
        lt = max(it.lead_time_days, 0)
        safety = z * sd * math.sqrt(lt)
        rop = avg * lt + safety
        annual = avg * 365
        holding = it.unit_cost * req.holding_rate
        eoq = math.sqrt(2 * annual * req.order_cost / holding) if holding > 0 and annual > 0 else 0.0
        days_cover = it.available / avg if avg > 0 else None
        out.append({
            "item_id": it.item_id, "sku": it.sku, "avg_daily_usage": round(avg, 3), "std_dev_daily": round(sd, 3),
            "lead_time_days": lt, "safety_stock": round(safety, 2), "reorder_point": round(rop, 2), "eoq": round(eoq, 2),
            "available": it.available, "days_of_cover": round(days_cover, 1) if days_cover is not None else None,
            "reorder_now": it.available <= rop,
        })
    return {"service_level": req.service_level, "z": round(z, 4), "items": out,
            "assumptions": ["Daily demand ~ Normal(mean, sd) and independent across days.", "Safety stock = z·σ·√LT, ROP = μ·LT + SS.", "EOQ = √(2·D·S / H) with H = unit cost × holding rate."]}


# ============================================================================ forecasting
def _ma(series: list[float], window: int, n: int) -> list[float]:
    s = list(series)
    out = []
    for _ in range(n):
        f = mean(s[-window:])
        out.append(f)
        s.append(f)
    return out


def _ses(series: list[float], alpha: float, n: int) -> list[float]:
    level = series[0]
    for x in series[1:]:
        level = alpha * x + (1 - alpha) * level
    return [level] * n


def _trend(series: list[float], n: int) -> list[float]:
    k = len(series)
    xs = list(range(k))
    xm, ym = mean(xs), mean(series)
    denom = sum((x - xm) ** 2 for x in xs) or 1
    slope = sum((x - xm) * (y - ym) for x, y in zip(xs, series)) / denom
    icpt = ym - slope * xm
    return [max(0.0, icpt + slope * (k + i)) for i in range(n)]


def _mae(actual: list[float], pred: list[float]) -> float:
    return mean(abs(a - p) for a, p in zip(actual, pred))


def forecast(req: ForecastRequest) -> dict:
    series = [p.qty for p in req.history]
    methods = {
        "moving_average": lambda s, n: _ma(s, min(req.window, len(s)), n),
        "exp_smoothing": lambda s, n: _ses(s, req.alpha, n),
        "linear_trend": lambda s, n: _trend(s, n),
    }
    holdout = min(3, len(series) // 3) or 1
    train, test = series[:-holdout], series[-holdout:]
    scores = {m: round(_mae(test, f(train, holdout)), 3) for m, f in methods.items()}
    chosen = min(scores, key=scores.get) if req.method == "auto" else req.method
    values = methods[chosen](series, req.periods)
    last = req.history[-1].period
    step = (req.history[-1].period - req.history[-2].period).days or 30
    total = sum(series)
    mape = None
    if all(t > 0 for t in test):
        preds = methods[chosen](train, holdout)
        mape = round(mean(abs(a - p) / a for a, p in zip(test, preds)) * 100, 1)
    return {
        "item_id": req.item_id, "method": chosen, "backtest_mae": scores, "backtest_mape_pct": mape,
        "forecast": [{"period": (last + timedelta(days=step * (i + 1))).isoformat(), "qty": round(v, 2)} for i, v in enumerate(values)],
        "history_total": total,
        "assumptions": [f"Back-tested on the last {holdout} periods; 'auto' picks the lowest MAE.", "Forecast is a baseline; promotions and seasonality are not modelled."],
    }


# ============================================================================ capacity
def capacity_plan(req: CapacityRequest) -> dict:
    wcs = {w.id: w for w in req.work_centers}
    unknown = [o.number for o in req.orders if o.work_center_id not in wcs]
    if unknown:
        raise PlanningError(f"orders reference unknown work centers: {unknown}")
    results = []
    for wc in req.work_centers:
        daily_units = wc.rate_per_hour * wc.efficiency * wc.hours_per_day
        down = req.downtime_hours.get(wc.id, 0.0)
        horizon_capacity_hours = max(0.0, wc.hours_per_day * req.horizon_days - down)
        orders = sorted([o for o in req.orders if o.work_center_id == wc.id], key=lambda o: (o.priority, o.due_date))
        cursor_hours = 0.0
        schedule = []
        for o in orders:
            hours = o.remaining_qty / (wc.rate_per_hour * wc.efficiency)
            start = cursor_hours
            cursor_hours += hours
            # Work starts on as_of (day 1); an order finishing within day N completes on as_of + N - 1.
            finish_day = req.as_of + timedelta(days=max(0, math.ceil(cursor_hours / wc.hours_per_day - 1e-9) - 1))
            schedule.append({"order": o.number, "hours": round(hours, 2), "start_offset_h": round(start, 2), "projected_finish": finish_day.isoformat(), "due_date": o.due_date.isoformat(), "late": finish_day > o.due_date, "days_late": max(0, (finish_day - o.due_date).days)})
        load = cursor_hours
        util = load / horizon_capacity_hours if horizon_capacity_hours else float("inf") if load else 0.0
        results.append({
            "work_center_id": wc.id, "code": wc.code, "daily_capacity_units": round(daily_units, 1),
            "capacity_hours": round(horizon_capacity_hours, 1), "load_hours": round(load, 1),
            "utilization_pct": round(util * 100, 1) if util != float("inf") else None,
            "overloaded": load > horizon_capacity_hours, "late_orders": sum(1 for s in schedule if s["late"]), "schedule": schedule,
        })
    return {"as_of": req.as_of.isoformat(), "horizon_days": req.horizon_days, "work_centers": results,
            "assumptions": ["Forward finite loading in (priority, due date) order.", "Effective rate = rated rate × efficiency.", "Planned downtime reduces horizon capacity hours."]}


# ============================================================================ shortages
def shortage_report(req: ShortageRequest) -> dict:
    stock = {s.item_id: s for s in req.stock}
    by_item: dict[str, dict] = {}
    for r in sorted(req.requirements, key=lambda r: r.need_date):
        open_need = max(0.0, r.required - r.reserved)
        if open_need <= 0:
            continue
        e = by_item.setdefault(r.item_id, {"item_id": r.item_id, "sku": r.sku, "open_requirement": 0.0, "earliest_need": r.need_date, "work_orders": []})
        e["open_requirement"] += open_need
        e["work_orders"].append(r.work_order)
    rows = []
    for item_id, e in by_item.items():
        s = stock.get(item_id)
        available = s.available if s else 0.0
        on_order = s.on_order if s else 0.0
        short_now = max(0.0, e["open_requirement"] - available)
        short_after_po = max(0.0, short_now - on_order)
        lt = s.lead_time_days if s else 7
        if short_now <= 0:
            continue
        days_to_need = (e["earliest_need"] - req.as_of).days
        severity = "CRITICAL" if short_after_po > 0 and days_to_need < lt else "HIGH" if short_after_po > 0 else "MEDIUM"
        rows.append({**e, "earliest_need": e["earliest_need"].isoformat(), "open_requirement": round(e["open_requirement"], 4), "available": available, "on_order": on_order,
                     "shortage": round(short_now, 4), "uncovered_after_open_pos": round(short_after_po, 4), "lead_time_days": lt, "days_to_need": days_to_need,
                     "severity": severity, "suggested_po_qty": round(short_after_po, 4)})
    order = {"CRITICAL": 0, "HIGH": 1, "MEDIUM": 2}
    rows.sort(key=lambda r: (order[r["severity"]], r["days_to_need"]))
    return {"as_of": req.as_of.isoformat(), "shortages": rows, "counts": {k: sum(1 for r in rows if r["severity"] == k) for k in order}}

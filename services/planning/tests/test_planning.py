import pytest

from app.models import CapacityRequest, ForecastRequest, ReorderRequest, ShortageRequest
from app.planning import PlanningError, capacity_plan, forecast, reorder_points, shortage_report, z_for


def test_z_interpolation():
    assert z_for(0.95) == pytest.approx(1.6449)
    assert 1.6449 < z_for(0.96) < 1.96


def test_reorder_point_formula():
    usage = [10, 12, 8, 10, 11, 9, 10, 10, 12, 8]
    r = reorder_points(ReorderRequest(service_level=0.95, items=[{"item_id": "x", "sku": "RM-X", "lead_time_days": 9, "daily_usage": usage, "unit_cost": 20, "available": 80}]))
    it = r["items"][0]
    # μ = 10, σ = √1.8 = 1.3416, SS = 1.6449 × 1.3416 × 3 = 6.62, ROP = 90 + 6.62
    assert it["avg_daily_usage"] == 10
    assert it["safety_stock"] == pytest.approx(6.62, abs=0.01)
    assert it["reorder_point"] == pytest.approx(96.62, abs=0.01)
    assert it["reorder_now"] is True
    assert it["eoq"] == pytest.approx((2 * 3650 * 500 / 4) ** 0.5, rel=1e-3)


def test_reorder_rejects_short_history():
    with pytest.raises(ValueError):
        ReorderRequest(items=[{"item_id": "x", "sku": "X", "lead_time_days": 3, "daily_usage": [1, 2]}])


def _hist(values):
    return [{"period": f"2026-{m:02d}-01", "qty": v} for m, v in enumerate(values, start=1)]


def test_forecast_trend_wins_on_trending_series():
    r = forecast(ForecastRequest(item_id="x", history=_hist([100, 110, 120, 130, 140, 150, 160, 170, 180]), periods=2))
    assert r["method"] == "linear_trend"
    assert r["forecast"][0]["qty"] == pytest.approx(190, abs=0.5)
    assert len(r["forecast"]) == 2


def test_forecast_flat_series_and_forced_method():
    r = forecast(ForecastRequest(item_id="x", history=_hist([50, 50, 50, 50, 50, 50]), method="moving_average"))
    assert r["method"] == "moving_average"
    assert all(f["qty"] == 50 for f in r["forecast"])


def test_forecast_rejects_duplicate_periods():
    with pytest.raises(ValueError):
        ForecastRequest(item_id="x", history=[{"period": "2026-01-01", "qty": 1}] * 4)


def test_capacity_flags_overload_and_late_orders():
    req = CapacityRequest(
        as_of="2026-12-01", horizon_days=5,
        work_centers=[{"id": "wc1", "code": "ASM", "rate_per_hour": 10, "hours_per_day": 8, "efficiency": 1}],
        orders=[
            {"id": "a", "number": "WO-A", "work_center_id": "wc1", "remaining_qty": 160, "due_date": "2026-12-02", "priority": 1},
            {"id": "b", "number": "WO-B", "work_center_id": "wc1", "remaining_qty": 400, "due_date": "2026-12-04", "priority": 2},
        ],
        downtime_hours={"wc1": 8},
    )
    r = capacity_plan(req)["work_centers"][0]
    assert r["capacity_hours"] == 32  # 5 × 8 − 8 downtime
    assert r["load_hours"] == 56
    assert r["overloaded"] is True
    assert r["schedule"][0]["late"] is False  # 16h → finishes day 2
    assert r["schedule"][1]["late"] is True


def test_capacity_unknown_work_center():
    with pytest.raises(PlanningError):
        capacity_plan(CapacityRequest(as_of="2026-12-01", work_centers=[{"id": "wc1", "code": "A", "rate_per_hour": 1, "hours_per_day": 8}], orders=[{"id": "a", "number": "WO", "work_center_id": "nope", "remaining_qty": 1, "due_date": "2026-12-02"}]))


def test_shortage_severity_and_open_po_coverage():
    r = shortage_report(ShortageRequest(
        as_of="2026-12-01",
        requirements=[
            {"work_order": "WO-1", "item_id": "a", "sku": "RM-A", "required": 100, "reserved": 0, "need_date": "2026-12-03"},
            {"work_order": "WO-2", "item_id": "a", "sku": "RM-A", "required": 50, "reserved": 0, "need_date": "2026-12-10"},
            {"work_order": "WO-1", "item_id": "b", "sku": "RM-B", "required": 30, "reserved": 0, "need_date": "2026-12-20"},
            {"work_order": "WO-3", "item_id": "c", "sku": "RM-C", "required": 10, "reserved": 10, "need_date": "2026-12-02"},
        ],
        stock=[
            {"item_id": "a", "sku": "RM-A", "available": 60, "on_order": 20, "lead_time_days": 7},
            {"item_id": "b", "sku": "RM-B", "available": 10, "on_order": 50, "lead_time_days": 5},
        ],
    ))
    rows = {s["sku"]: s for s in r["shortages"]}
    assert rows["RM-A"]["shortage"] == 90 and rows["RM-A"]["uncovered_after_open_pos"] == 70
    assert rows["RM-A"]["severity"] == "CRITICAL"
    assert rows["RM-B"]["severity"] == "MEDIUM"  # open PO covers it
    assert "RM-C" not in rows  # fully reserved
    assert r["shortages"][0]["sku"] == "RM-A"

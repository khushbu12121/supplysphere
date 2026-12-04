import copy

import pytest

from app.models import MrpRequest
from app.planning import PlanningError, low_level_codes, round_lot, run_mrp


def by_sku(resp):
    return {o.sku: o for o in resp.planned_orders}


def test_multi_level_explosion_nets_stock_and_receipts(bike_dataset):
    resp = run_mrp(MrpRequest(**bike_dataset))
    orders = by_sku(resp)
    # Bikes: 50 demand − 5 available = 45 to make, released 2 days early.
    assert orders["FG-BIKE"].action == "MAKE"
    assert orders["FG-BIKE"].qty == 45
    assert str(orders["FG-BIKE"].release_date) == "2026-12-18"
    # Frames: 45 needed − 10 available = 35.
    assert orders["SF-FRAME"].qty == 35
    # Wheels: 90 needed; available 40 − safety 10 = 30, + 20 receipt = 50 → buy 40.
    assert orders["RM-WHEEL"].qty == 40 and orders["RM-WHEEL"].action == "BUY"
    # Tube: 35 × 2.5 × 1.04 = 91 KG − 50 = 41 → raised to MOQ 100.
    assert orders["RM-TUBE"].qty == 100


def test_low_level_codes_and_ordering(bike_dataset):
    resp = run_mrp(MrpRequest(**bike_dataset))
    llc = {p.sku: p.low_level_code for p in resp.items}
    assert llc == {"FG-BIKE": 0, "SF-FRAME": 1, "RM-WHEEL": 1, "RM-TUBE": 2}


def test_no_orders_when_stock_covers_demand(bike_dataset):
    ds = copy.deepcopy(bike_dataset)
    ds["demands"][0]["qty"] = 5
    resp = run_mrp(MrpRequest(**ds))
    assert resp.planned_orders == []
    assert resp.summary["planned_orders"] == 0


def test_past_due_flag_when_lead_time_exceeds_window(bike_dataset):
    ds = copy.deepcopy(bike_dataset)
    ds["demands"][0]["due_date"] = "2026-12-05"
    resp = run_mrp(MrpRequest(**ds))
    assert by_sku(resp)["RM-TUBE"].past_due is True
    assert resp.summary["past_due_orders"] >= 1


def test_circular_bom_rejected(bike_dataset):
    ds = copy.deepcopy(bike_dataset)
    ds["boms"].append({"product_id": "tube", "output_qty": 1, "components": [{"component_id": "bike", "qty_per_output": 1}]})
    with pytest.raises(PlanningError, match="circular"):
        run_mrp(MrpRequest(**ds))


def test_unknown_component_rejected_by_validation(bike_dataset):
    ds = copy.deepcopy(bike_dataset)
    ds["boms"][0]["components"].append({"component_id": "ghost", "qty_per_output": 1})
    with pytest.raises(ValueError):
        MrpRequest(**ds)


def test_round_lot():
    assert round_lot(41, 100, 0) == 100
    assert round_lot(130, 100, 25) == 150
    assert round_lot(7, 0, 0) == 7


def test_llc_diamond():
    boms = {"A": [("B", 1), ("C", 1)], "B": [("C", 1)]}
    assert low_level_codes(["A", "B", "C"], boms) == {"A": 0, "B": 1, "C": 2}


def test_demand_outside_horizon_ignored(bike_dataset):
    ds = copy.deepcopy(bike_dataset)
    ds["demands"][0]["due_date"] = "2027-06-01"
    assert run_mrp(MrpRequest(**ds)).planned_orders == []

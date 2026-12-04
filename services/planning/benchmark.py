"""Small performance + correctness benchmark for the MRP engine.

Generates N finished products × 3-level BOMs and times run_mrp, checking that
every planned order covers its net requirement (no negative projected stock).
Usage:  python benchmark.py [products]
"""
import random
import sys
import time
from datetime import date, timedelta

from app.models import MrpRequest
from app.planning import run_mrp


def build(n_products: int, seed: int = 7) -> dict:
    rnd = random.Random(seed)
    raws = [{"id": f"r{i}", "sku": f"RM-{i:04d}", "type": "RAW", "lead_time_days": rnd.randint(3, 20), "available": rnd.randint(0, 500), "safety_stock": rnd.randint(0, 50), "min_order_qty": 50} for i in range(n_products * 2)]
    semis = [{"id": f"s{i}", "sku": f"SF-{i:04d}", "type": "SEMI_FINISHED", "lead_time_days": 2, "available": rnd.randint(0, 50)} for i in range(n_products)]
    fgs = [{"id": f"f{i}", "sku": f"FG-{i:04d}", "type": "FINISHED", "lead_time_days": 1, "available": rnd.randint(0, 20)} for i in range(n_products)]
    boms = []
    for i in range(n_products):
        boms.append({"product_id": f"f{i}", "components": [{"component_id": f"s{i}", "qty_per_output": 1}, {"component_id": f"r{rnd.randrange(len(raws))}", "qty_per_output": rnd.randint(1, 4)}]})
        boms.append({"product_id": f"s{i}", "components": [{"component_id": f"r{rnd.randrange(len(raws))}", "qty_per_output": round(rnd.uniform(0.5, 3), 2), "scrap_pct": 2}]})
    start = date(2026, 12, 1)
    demands = [{"item_id": f"f{rnd.randrange(n_products)}", "qty": rnd.randint(5, 80), "due_date": (start + timedelta(days=rnd.randint(5, 55))).isoformat()} for _ in range(n_products * 3)]
    return {"as_of": start.isoformat(), "horizon_days": 60, "items": raws + semis + fgs, "boms": boms, "demands": demands}


if __name__ == "__main__":
    n = int(sys.argv[1]) if len(sys.argv) > 1 else 500
    req = MrpRequest(**build(n))
    t0 = time.perf_counter()
    resp = run_mrp(req)
    ms = (time.perf_counter() - t0) * 1000
    bad = [p for p in resp.items if p.projected_end < -1e-6]
    print(f"items={len(req.items)} boms={len(req.boms)} demands={len(req.demands)} planned_orders={len(resp.planned_orders)} time_ms={ms:.1f} negative_projections={len(bad)}")
    assert not bad, "correctness: projected stock went negative"

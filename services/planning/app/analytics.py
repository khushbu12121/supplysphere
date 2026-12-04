"""Operations analytics: supplier performance, inventory aging, yield, fulfilment, downtime."""
from __future__ import annotations

from collections import defaultdict
from statistics import mean

from .models import AgingRequest, DowntimeRequest, FulfilmentRequest, SupplierPerfRequest, YieldRequest

DAY = 86400.0


def _pct(n: float, d: float) -> float | None:
    return round(n / d * 100, 1) if d else None


def supplier_performance(req: SupplierPerfRequest) -> dict:
    groups: dict[str, list] = defaultdict(list)
    for o in req.orders:
        groups[o.supplier_id].append(o)
    rows = []
    for sid, orders in groups.items():
        on_time = late = 0
        delays, lead_times = [], []
        ordered = received = rejected = value = 0.0
        open_late = 0
        for o in orders:
            ordered += o.ordered_qty
            value += o.value
            received += sum(r.received for r in o.receipts)
            rejected += sum(r.rejected for r in o.receipts)
            if o.receipts:
                first = min(r.received_at for r in o.receipts)
                delay = (first - o.expected_date).total_seconds() / DAY
                lead_times.append((first - o.order_date).total_seconds() / DAY)
                if delay <= req.grace_days:
                    on_time += 1
                else:
                    late += 1
                    delays.append(delay)
            elif o.expected_date < req.as_of:
                open_late += 1
                delays.append((req.as_of - o.expected_date).total_seconds() / DAY)
        delivered = on_time + late
        otd = on_time / delivered if delivered else 0.0
        fill = min(1.0, received / ordered) if ordered else 0.0
        quality = 1 - (rejected / (received + rejected)) if (received + rejected) else 1.0
        # Weighted scorecard: delivery 40%, quality 35%, fill 25%. Open overdue POs count as misses.
        otd_adj = on_time / (delivered + open_late) if (delivered + open_late) else 0.0
        score = round((0.40 * otd_adj + 0.35 * quality + 0.25 * fill) * 100, 1)
        grade = "A" if score >= 90 else "B" if score >= 80 else "C" if score >= 65 else "D"
        rows.append({
            "supplier_id": sid, "supplier_name": orders[0].supplier_name, "orders": len(orders), "spend": round(value, 2),
            "on_time_pct": round(otd * 100, 1) if delivered else None, "fill_rate_pct": round(fill * 100, 1),
            "reject_rate_pct": round((1 - quality) * 100, 2), "avg_delay_days": round(mean(delays), 1) if delays else 0.0,
            "avg_lead_time_days": round(mean(lead_times), 1) if lead_times else None, "open_overdue_pos": open_late,
            "score": score, "grade": grade,
        })
    rows.sort(key=lambda r: -r["score"])
    return {"suppliers": rows, "method": "score = 40% on-time (incl. open overdue POs) + 35% quality (1 − reject rate) + 25% fill rate"}


def inventory_aging(req: AgingRequest) -> dict:
    edges = sorted(req.buckets)
    labels = [f"0-{edges[0]}"] + [f"{a + 1}-{b}" for a, b in zip(edges, edges[1:])] + [f"{edges[-1]}+"]
    buckets = {l: {"bucket": l, "qty": 0.0, "value": 0.0, "lots": 0} for l in labels}
    per_item: dict[str, dict] = {}
    slow = []
    total_value = 0.0
    for lot in req.lots:
        if lot.qty <= 0:
            continue
        age = (req.as_of - lot.received_at).total_seconds() / DAY
        idx = next((i for i, e in enumerate(edges) if age <= e), len(edges))
        b = buckets[labels[idx]]
        val = lot.qty * lot.unit_cost
        b["qty"] += lot.qty
        b["value"] += val
        b["lots"] += 1
        total_value += val
        it = per_item.setdefault(lot.item_id, {"item_id": lot.item_id, "sku": lot.sku, "qty": 0.0, "value": 0.0, "oldest_days": 0.0, "weighted_age": 0.0})
        it["qty"] += lot.qty
        it["value"] += val
        it["oldest_days"] = max(it["oldest_days"], age)
        it["weighted_age"] += age * lot.qty
        if age > req.slow_moving_days:
            slow.append({"sku": lot.sku, "qty": lot.qty, "age_days": round(age), "value": round(val, 2), "status": lot.status})
    items = []
    for it in per_item.values():
        it["avg_age_days"] = round(it.pop("weighted_age") / it["qty"], 1) if it["qty"] else 0
        it["oldest_days"] = round(it["oldest_days"], 1)
        it["value"] = round(it["value"], 2)
        items.append(it)
    for b in buckets.values():
        b["value"] = round(b["value"], 2)
        b["value_pct"] = _pct(b["value"], total_value)
    return {"total_value": round(total_value, 2), "buckets": list(buckets.values()), "items": sorted(items, key=lambda i: -i["avg_age_days"]), "slow_moving": sorted(slow, key=lambda s: -s["age_days"])}


def production_yield(req: YieldRequest) -> dict:
    good = sum(b.good for b in req.batches)
    scrap = sum(b.scrap for b in req.batches)
    inspected = [b for b in req.batches if b.first_result]
    fpy = sum(1 for b in inspected if b.first_result == "PASS")
    per: dict[str, dict] = defaultdict(lambda: {"good": 0.0, "scrap": 0.0, "batches": 0, "rejected": 0})
    for b in req.batches:
        p = per[b.sku]
        p["good"] += b.good
        p["scrap"] += b.scrap
        p["batches"] += 1
        p["rejected"] += 1 if b.final_status == "REJECTED" else 0
    products = [{"sku": k, **v, "yield_pct": _pct(v["good"], v["good"] + v["scrap"])} for k, v in per.items()]
    return {
        "batches": len(req.batches), "good_qty": good, "scrap_qty": scrap,
        "yield_pct": _pct(good, good + scrap), "first_pass_yield_pct": _pct(fpy, len(inspected)),
        "rejected_batches": sum(1 for b in req.batches if b.final_status == "REJECTED"),
        "products": sorted(products, key=lambda p: p["yield_pct"] or 0),
    }


def order_fulfilment(req: FulfilmentRequest) -> dict:
    active = [o for o in req.orders if o.status != "CANCELLED"]
    shipped = [o for o in active if o.shipped_at]
    on_time = [o for o in shipped if o.shipped_at <= o.requested_date]
    backlog = [o for o in active if not o.shipped_at]
    overdue = [o for o in backlog if o.requested_date < req.as_of]
    cycle = [(o.shipped_at - o.created_at).total_seconds() / DAY for o in shipped]
    return {
        "orders": len(active), "shipped": len(shipped), "delivered": sum(1 for o in active if o.delivered_at),
        "on_time_ship_pct": _pct(len(on_time), len(shipped)), "otif_pct": _pct(len(on_time), len(active)),
        "avg_cycle_time_days": round(mean(cycle), 2) if cycle else None, "backlog_orders": len(backlog), "overdue_orders": len(overdue),
        "backlog_qty": sum(o.qty for o in backlog), "overdue": [o.number for o in overdue],
    }


def downtime_report(req: DowntimeRequest) -> dict:
    days = (req.period_end - req.period_start).total_seconds() / DAY
    by_wc: dict[str, dict] = {k: {"work_center": k, "events": 0, "downtime_hours": 0.0, "scheduled_hours": round(v * days, 1)} for k, v in req.scheduled_hours_per_day.items()}
    by_cat: dict[str, float] = defaultdict(float)
    for e in req.events:
        end = e.ended_at or req.period_end
        s, f = max(e.started_at, req.period_start), min(end, req.period_end)
        if f <= s:
            continue
        hrs = (f - s).total_seconds() / 3600
        w = by_wc.setdefault(e.work_center, {"work_center": e.work_center, "events": 0, "downtime_hours": 0.0, "scheduled_hours": 0.0})
        w["events"] += 1
        w["downtime_hours"] += hrs
        by_cat[e.category] += hrs
    rows = []
    for w in by_wc.values():
        sched = w["scheduled_hours"]
        up = max(0.0, sched - w["downtime_hours"])
        w["downtime_hours"] = round(w["downtime_hours"], 2)
        w["availability_pct"] = _pct(up, sched)
        w["mttr_hours"] = round(w["downtime_hours"] / w["events"], 2) if w["events"] else None
        w["mtbf_hours"] = round(up / w["events"], 1) if w["events"] else None
        rows.append(w)
    total = sum(by_cat.values())
    pareto, cum = [], 0.0
    for cat, h in sorted(by_cat.items(), key=lambda kv: -kv[1]):
        cum += h
        pareto.append({"category": cat, "hours": round(h, 2), "pct": _pct(h, total), "cumulative_pct": _pct(cum, total)})
    return {"period_days": round(days, 1), "total_downtime_hours": round(total, 2), "work_centers": sorted(rows, key=lambda r: r["availability_pct"] or 0), "pareto": pareto}

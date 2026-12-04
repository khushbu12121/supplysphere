"""HTTP-level tests (FastAPI TestClient / HTTPX) for analytics and error handling."""


def test_health(client):
    r = client.get("/health")
    assert r.status_code == 200 and r.json()["status"] == "ok"


def test_mrp_endpoint_roundtrip(client, bike_dataset):
    r = client.post("/v1/mrp", json=bike_dataset, headers={"x-request-id": "test-123"})
    assert r.status_code == 200
    assert r.headers["x-request-id"] == "test-123"
    body = r.json()
    assert body["summary"]["make_orders"] == 2 and body["summary"]["buy_orders"] == 2
    assert len(body["assumptions"]) >= 4


def test_mrp_validation_error_is_structured(client, bike_dataset):
    bike_dataset["items"][0]["lead_time_days"] = -1
    r = client.post("/v1/mrp", json=bike_dataset)
    assert r.status_code == 422
    assert r.json()["error"]["code"] == "VALIDATION_ERROR"
    assert any("lead_time_days" in d["loc"] for d in r.json()["error"]["details"])


def test_mrp_circular_bom_returns_422(client, bike_dataset):
    bike_dataset["boms"].append({"product_id": "tube", "components": [{"component_id": "bike", "qty_per_output": 1}]})
    r = client.post("/v1/mrp", json=bike_dataset)
    assert r.status_code == 422 and r.json()["error"]["code"] == "PLANNING_ERROR"


def test_extra_fields_rejected(client):
    r = client.post("/v1/analytics/production-yield", json={"batches": [], "hack": True})
    assert r.status_code == 422


def test_supplier_performance_scorecard(client):
    orders = [
        {"supplier_id": "s1", "supplier_name": "Good Co", "po_number": "PO-1", "order_date": "2026-11-01T00:00:00", "expected_date": "2026-11-10T00:00:00", "ordered_qty": 100, "value": 1000,
         "receipts": [{"received_at": "2026-11-09T10:00:00", "received": 100, "rejected": 0}]},
        {"supplier_id": "s2", "supplier_name": "Late Co", "po_number": "PO-2", "order_date": "2026-11-01T00:00:00", "expected_date": "2026-11-05T00:00:00", "ordered_qty": 100, "value": 900,
         "receipts": [{"received_at": "2026-11-09T00:00:00", "received": 80, "rejected": 20}]},
        {"supplier_id": "s2", "supplier_name": "Late Co", "po_number": "PO-3", "order_date": "2026-11-01T00:00:00", "expected_date": "2026-11-20T00:00:00", "ordered_qty": 50, "value": 500, "receipts": []},
    ]
    r = client.post("/v1/analytics/supplier-performance", json={"as_of": "2026-12-01T00:00:00", "orders": orders})
    rows = {s["supplier_id"]: s for s in r.json()["suppliers"]}
    assert rows["s1"]["on_time_pct"] == 100 and rows["s1"]["grade"] == "A"
    assert rows["s2"]["on_time_pct"] == 0 and rows["s2"]["avg_delay_days"] > 4
    assert rows["s2"]["reject_rate_pct"] == 20 and rows["s2"]["open_overdue_pos"] == 1
    assert r.json()["suppliers"][0]["supplier_id"] == "s1"


def test_inventory_aging_buckets(client):
    lots = [
        {"item_id": "a", "sku": "A", "qty": 10, "unit_cost": 2, "received_at": "2026-11-25T00:00:00"},
        {"item_id": "a", "sku": "A", "qty": 5, "unit_cost": 2, "received_at": "2026-09-01T00:00:00"},
        {"item_id": "b", "sku": "B", "qty": 0, "unit_cost": 9, "received_at": "2026-01-01T00:00:00"},
    ]
    r = client.post("/v1/analytics/inventory-aging", json={"as_of": "2026-12-01T00:00:00", "lots": lots}).json()
    b = {x["bucket"]: x for x in r["buckets"]}
    assert b["0-30"]["qty"] == 10 and b["90+"]["qty"] == 5
    assert r["total_value"] == 30
    assert r["slow_moving"][0]["sku"] == "A"
    assert len(r["items"]) == 1  # zero-qty lot ignored


def test_production_yield(client):
    batches = [
        {"batch_number": "B1", "work_order": "W1", "sku": "FG", "good": 90, "scrap": 10, "first_result": "PASS", "final_status": "RELEASED"},
        {"batch_number": "B2", "work_order": "W1", "sku": "FG", "good": 50, "scrap": 0, "first_result": "HOLD", "final_status": "RELEASED"},
        {"batch_number": "B3", "work_order": "W2", "sku": "FG2", "good": 0, "scrap": 20, "first_result": None, "final_status": "REJECTED"},
    ]
    r = client.post("/v1/analytics/production-yield", json={"batches": batches}).json()
    assert r["yield_pct"] == round(140 / 170 * 100, 1)
    assert r["first_pass_yield_pct"] == 50.0
    assert r["rejected_batches"] == 1


def test_order_fulfilment(client):
    orders = [
        {"number": "D1", "created_at": "2026-11-01T00:00:00", "requested_date": "2026-11-05T00:00:00", "shipped_at": "2026-11-04T00:00:00", "qty": 10, "status": "SHIPPED"},
        {"number": "D2", "created_at": "2026-11-01T00:00:00", "requested_date": "2026-11-03T00:00:00", "shipped_at": "2026-11-06T00:00:00", "qty": 10, "status": "DELIVERED", "delivered_at": "2026-11-08T00:00:00"},
        {"number": "D3", "created_at": "2026-11-20T00:00:00", "requested_date": "2026-11-25T00:00:00", "qty": 4, "status": "ALLOCATED"},
        {"number": "D4", "created_at": "2026-11-20T00:00:00", "requested_date": "2026-11-25T00:00:00", "qty": 4, "status": "CANCELLED"},
    ]
    r = client.post("/v1/analytics/order-fulfilment", json={"as_of": "2026-12-01T00:00:00", "orders": orders}).json()
    assert r["orders"] == 3 and r["on_time_ship_pct"] == 50.0
    assert r["overdue"] == ["D3"] and r["backlog_qty"] == 4


def test_downtime_pareto_and_clipping(client):
    body = {
        "period_start": "2026-11-01T00:00:00", "period_end": "2026-11-11T00:00:00",
        "scheduled_hours_per_day": {"ASM-1": 16},
        "events": [
            {"work_center": "ASM-1", "category": "BREAKDOWN", "started_at": "2026-11-02T00:00:00", "ended_at": "2026-11-02T06:00:00"},
            {"work_center": "ASM-1", "category": "CHANGEOVER", "started_at": "2026-11-03T00:00:00", "ended_at": "2026-11-03T02:00:00"},
            {"work_center": "ASM-1", "category": "BREAKDOWN", "started_at": "2026-10-31T22:00:00", "ended_at": "2026-11-01T02:00:00"},
        ],
    }
    r = client.post("/v1/analytics/downtime", json=body).json()
    assert r["total_downtime_hours"] == 10  # 6 + 2 + 2 (clipped to period)
    assert r["pareto"][0]["category"] == "BREAKDOWN" and r["pareto"][0]["pct"] == 80
    wc = r["work_centers"][0]
    assert wc["availability_pct"] == round(150 / 160 * 100, 1)


def test_downtime_invalid_period(client):
    r = client.post("/v1/analytics/downtime", json={"period_start": "2026-11-02T00:00:00", "period_end": "2026-11-01T00:00:00", "scheduled_hours_per_day": {}, "events": []})
    assert r.status_code == 422

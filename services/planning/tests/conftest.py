import pytest
from fastapi.testclient import TestClient

from app.main import app


@pytest.fixture()
def client():
    return TestClient(app)


@pytest.fixture()
def bike_dataset():
    """Two-level BOM: BIKE ← FRAME(semi) + WHEEL×2 ; FRAME ← TUBE 2.5 KG (+4% scrap)."""
    return {
        "as_of": "2026-12-01",
        "horizon_days": 60,
        "items": [
            {"id": "bike", "sku": "FG-BIKE", "type": "FINISHED", "lead_time_days": 2, "available": 5, "safety_stock": 0},
            {"id": "frame", "sku": "SF-FRAME", "type": "SEMI_FINISHED", "lead_time_days": 3, "available": 10},
            {"id": "wheel", "sku": "RM-WHEEL", "type": "RAW", "lead_time_days": 7, "available": 40, "safety_stock": 10},
            {"id": "tube", "sku": "RM-TUBE", "type": "RAW", "unit": "KG", "lead_time_days": 10, "available": 50, "min_order_qty": 100},
        ],
        "boms": [
            {"product_id": "bike", "output_qty": 1, "components": [{"component_id": "frame", "qty_per_output": 1}, {"component_id": "wheel", "qty_per_output": 2}]},
            {"product_id": "frame", "output_qty": 1, "components": [{"component_id": "tube", "qty_per_output": 2.5, "scrap_pct": 4}]},
        ],
        "demands": [{"item_id": "bike", "qty": 50, "due_date": "2026-12-20", "reference": "SO-1"}],
        "scheduled_receipts": [{"item_id": "wheel", "qty": 20, "due_date": "2026-12-10"}],
    }

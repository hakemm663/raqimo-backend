"""A shortened list must never read as the whole list (it once turned 15 salaries into 13)."""
import json

from app import tools


def test_payroll_is_counted_and_added_up_for_everyone():
    people = [{"fullName": f"P{i}", "jobTitle": "Packer", "baseSalary": 1000, "net": 900 if i < 2 else None,
               "paidAt": "2026-12-20" if i < 2 else None} for i in range(15)]
    out = tools._payroll(people)
    assert (out["employees"], out["base_salaries_total_per_month"]) == (15, 15000)
    assert (out["paid_total"], out["still_to_pay_people"], out["still_to_pay_total"]) == (1800, 13, 13000)


def test_untracked_and_archived_products_are_not_out_of_stock():
    rows = [{"name": "Grapes", "track_stock": True, "stock_qty": 0, "is_active": True},
            {"name": "Artichokes", "track_stock": False, "stock_qty": 0, "is_active": True},
            {"name": "Old size", "track_stock": True, "stock_qty": 0, "is_active": False}]
    out = tools._products(rows)
    assert (out["out_of_stock_count"], out["out_of_stock"], out["active_products"]) == (1, "Grapes", 2)
    assert out["list"][1]["stock"] == "not tracked"


def test_a_cut_list_says_so():
    assert "PARTIAL: 12 of 15" in json.loads(tools.compact([{"i": i} for i in range(15)]))[-1]
    assert "PARTIAL" not in tools.compact([{"i": i} for i in range(12)])


def test_a_digest_leaves_an_unknown_shape_alone():
    assert tools._payroll({"error": "x"}) == {"error": "x"} and tools._products("x") == "x"

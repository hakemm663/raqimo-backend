import json

import httpx
import pytest
from fastapi.testclient import TestClient

from app import agent as agent_loop
from app import llm, main, tools

H = {"x-agent-key": "k" * 32}
client = TestClient(main.app)


@pytest.fixture(autouse=True)
def env(monkeypatch):
    monkeypatch.setenv("AI_AGENT_KEY", "k" * 32)
    monkeypatch.setenv("GROQ_API_KEY", "test")
    monkeypatch.setattr(tools, "API_URL", "https://api.example.test/api/v1")


def body(**over):
    b = {"question": "How much am I owed and add a follow-up with Mona tomorrow 10am", "business": {"name": "Nile", "currency": "EGP"},
         "business_id": "02bd3679-918a-4bc4-9508-856f4738a51c", "token": "t" * 40, "role": "owner", "today": "2026-12-14"}
    b.update(over)
    return b


def scripted(replies):
    """Replace llm.chat with a script of replies; records the messages it saw."""
    seen = []

    async def fake(messages, usage, **kw):
        seen.append({"messages": [dict(m) for m in messages], "tools": kw.get("tools")})
        usage.input_tokens += 100
        usage.output_tokens += 20
        usage.calls += 1
        return replies.pop(0)
    return fake, seen


def call(name, args, id_="c1"):
    return {"id": id_, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}


def test_agent_requires_key():
    assert client.post("/v1/agent", json=body()).status_code == 401


def test_agent_reads_then_prepares_action(monkeypatch):
    fake, seen = scripted([
        llm.Reply(None, [call("business_snapshot", {"period": "month"}), call("find_customers", {"search": "Mona"}, "c2")]),
        llm.Reply(None, [call("schedule_follow_up", {"title": "Call Mona", "due_at": "2026-12-15T10:00:00", "customer_id": "e1000000-0000-0000-0000-000000000001"})]),
        llm.Reply("You're owed EGP 1,000. I prepared the follow-up — tap Confirm.", []),
    ])
    monkeypatch.setattr(llm, "chat", fake)
    calls = []

    def handler(request: httpx.Request):
        calls.append((request.url.path, dict(request.url.params), request.headers.get("authorization"), request.headers.get("x-business-id")))
        if request.url.path.endswith("/reports/home"):
            return httpx.Response(200, json={"success": True, "data": {"outstanding": 1000}})
        return httpx.Response(200, json={"success": True, "data": {"data": [{"id": "e1", "name": "Mona"}], "pagination": {}}})
    real = httpx.AsyncClient
    monkeypatch.setattr(tools.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))

    r = client.post("/v1/agent", json=body(), headers=H).json()
    assert r["answer"].startswith("You're owed EGP 1,000")
    assert [{k: p[k] for k in ("tool", "arguments")} for p in r["proposals"]] == [{"tool": "schedule_follow_up", "arguments": {"title": "Call Mona", "due_at": "2026-12-15T10:00:00", "customer_id": "e1000000-0000-0000-0000-000000000001"}}]
    # v3: each proposal says how the owner's autonomy level treats it (advisory; the server decides)
    assert r["proposals"][0]["autonomy"] == "approve" and r["proposals"][0]["risk"] == "low"
    assert r["tools_used"] == ["business_snapshot", "find_customers"]
    assert r["usage"]["calls"] == 3 and r["usage"]["input_tokens"] == 300
    # reads go to the configured API only, as the person, scoped to their business
    assert calls[0][0] == "/api/v1/reports/home" and calls[0][1] == {"period": "month"}
    assert calls[0][2] == "Bearer " + "t" * 40 and calls[0][3] == body()["business_id"]
    # the read result went back to the model as a tool message
    tool_msgs = [m for m in seen[1]["messages"] if m["role"] == "tool"]
    assert '"outstanding":1000' in tool_msgs[0]["content"]


def test_disallowed_action_is_refused(monkeypatch):
    fake, _ = scripted([llm.Reply(None, [call("void_invoice", {"invoice_number": "INV-1"})]), llm.Reply("I can't do that for your role.", [])])
    monkeypatch.setattr(llm, "chat", fake)
    r = client.post("/v1/agent", json=body(allowed_actions=["create_lead"]), headers=H).json()
    assert r["proposals"] == []


def test_actions_capped(monkeypatch):
    many = [call("create_lead", {"name": f"L{i}"}, f"c{i}") for i in range(5)]
    fake, _ = scripted([llm.Reply(None, many), llm.Reply("Prepared.", [])])
    monkeypatch.setattr(llm, "chat", fake)
    assert len(client.post("/v1/agent", json=body(), headers=H).json()["proposals"]) == agent_loop.MAX_ACTIONS


def test_role_errors_and_bad_ids_are_safe(monkeypatch):
    async def go():
        return await tools.run_read("customer_statement", {"customer_id": "../../admin"}, "t" * 40, "b")
    import asyncio
    assert json.loads(asyncio.run(go()))["error"] == "invalid_arguments"


def test_tool_results_are_compacted():
    assert len(json.loads(tools.compact({"data": [{"i": i} for i in range(500)]}))["data"]) == tools.MAX_ROWS
    assert len(tools.compact({"blob": "x" * 20000})) < tools.MAX_CHARS + 100


def test_complete_json_mode(monkeypatch):
    fake, _ = scripted([llm.Reply('```json\n{"headline": {"en": "Good", "ar": "جيد"}}\n```', [])])
    monkeypatch.setattr(llm, "chat", fake)
    r = client.post("/v1/complete", json={"messages": [{"role": "user", "content": "hi"}], "json": True}, headers=H).json()
    assert r["json"] == {"headline": {"en": "Good", "ar": "جيد"}} and r["usage"]["calls"] == 1


def test_agent_validates_input():
    assert client.post("/v1/agent", json=body(business_id="nope"), headers=H).status_code == 422


def test_complete_vision_uses_vision_model(monkeypatch):
    seen = {}

    async def fake(messages, usage, **kw):
        seen.update(kw)
        return llm.Reply('{"total": 120}', [])
    monkeypatch.setattr(llm, "chat", fake)
    img = [{"role": "user", "content": [{"type": "text", "text": "Read"}, {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA"}}]}]
    r = client.post("/v1/complete", json={"messages": img, "json": True, "vision": True}, headers=H).json()
    assert seen["model"] == llm.VISION_MODEL and r["json"] == {"total": 120}


def test_list_tasks_filters_are_closed_lists():
    path, q = tools.READ["list_tasks"][1]({"due": "week", "status": "done", "priority": "sometime", "mine": True,
                                           "project_id": "e4000000-0000-0000-0000-000000000001", "tag": "web"})
    assert path == "/work/tasks"
    assert q["status"] == "done" and q["priority"] is None and q["assignee"] == "me"
    assert q["projectId"] == "e4000000-0000-0000-0000-000000000001" and q["tag"] == "web"


def test_list_tasks_refuses_a_bad_project_id(monkeypatch):
    async def go():
        return await tools.run_read("list_tasks", {"project_id": "../admin"}, "t" * 40, "b")
    import asyncio
    assert json.loads(asyncio.run(go()))["error"] == "invalid_arguments"


def test_task_actions_follow_the_role_allow_list():
    names = lambda allowed: {d["function"]["name"] for d in tools.tool_defs(allowed)}
    sales = names(["create_task", "update_task_status", "add_task_comment"])
    assert {"create_task", "update_task_status", "add_task_comment", "tasks_overview", "team_workload", "list_projects"} <= sales
    assert "update_task_status" not in names([])
    status = tools.ACTIONS["update_task_status"]["function"]["parameters"]["properties"]["status"]["enum"]
    assert "cancelled" in status and "finished" not in status


def test_budget_tools():
    assert tools.READ["budget_status"][1]({"month": "2026-12-01"}) == ("/expense-budgets", {"month": "2026-12-01"})
    assert tools.READ["unusual_expenses"][1]({}) == ("/expenses", {"unusual": "true", "limit": 20})
    assert tools.ACTIONS["set_budget"]["function"]["parameters"]["required"] == ["amount"]


def test_payment_reminder_tools():
    assert tools.READ["payment_reminders"][1]({"status": "failed"}) == ("/invoice-reminders", {"status": "failed", "limit": 30})
    assert tools.ACTIONS["set_customer_reminders"]["function"]["parameters"]["required"] == ["customer_id", "enabled"]


def test_recurring_invoice_tools():
    assert tools.READ["recurring_invoices"][1]({"status": "paused"}) == ("/recurring-invoices", {"status": "paused", "limit": 30})
    req = tools.ACTIONS["create_recurring_invoice"]["function"]["parameters"]["required"]
    assert req == ["customer_id", "items", "frequency"]
    assert tools.ACTIONS["set_recurring_invoice_status"]["function"]["parameters"]["properties"]["status"]["enum"] == ["active", "paused"]


def test_crm_scoring_tools():
    path, q = tools.READ["hot_leads"][1]({"band": "hot"})
    assert path == "/customers" and q["sort"] == "score" and q["band"] == "hot" and q["stages"] == "lead,prospect"
    assert tools.READ["hot_leads"][1]({"band": "boiling"})[1]["band"] is None
    assert tools.ACTIONS["start_project_from_deal"]["function"]["parameters"]["required"] == ["deal_id"]
    assert "start_project_from_deal" not in {d["function"]["name"] for d in tools.tool_defs(["create_task"])}


def test_lead_sources_tool():
    path, q = tools.READ["lead_sources"][1]({"group": "campaign", "from": "2026-11-01", "to": "2026-11-30"})
    assert path == "/social/ads/attribution" and q == {"group": "campaign", "from": "2026-11-01", "to": "2026-11-30"}
    assert tools.READ["lead_sources"][1]({"group": "country"})[1]["group"] is None


def test_inbox_tools():
    assert tools.READ["inbox_overview"][1]({}) == ("/social/inbox/stats", {})
    props = tools.ACTIONS["assign_conversation"]["function"]["parameters"]
    assert props["required"] == ["conversation_id", "user_id"]
    assert "assign_conversation" not in {d["function"]["name"] for d in tools.tool_defs([])}


def test_social_channels_tool_reads_status_only():
    assert tools.READ["social_channels"][1]({"anything": "x"}) == ("/social/status", {})
    assert tools.READ["social_channels"][0]["function"]["parameters"]["properties"] == {}


def test_stock_tools():
    # list_orders READ tool
    path, q = tools.READ["list_orders"][1]({"status": "pending", "search": "Ahmed"})
    assert path == "/commerce/orders" and q["status"] == "pending" and q["search"] == "Ahmed" and q["limit"] == 30
    assert tools.READ["list_orders"][1]({})[1]["status"] is None

    # adjust_stock ACTION tool
    req = tools.ACTIONS["adjust_stock"]["function"]["parameters"]["required"]
    assert "product_id" in req and "qty_change" in req
    reasons = tools.ACTIONS["adjust_stock"]["function"]["parameters"]["properties"]["reason"]["enum"]
    assert reasons == ["purchase", "adjustment", "return"]

    # staff sees adjust_stock but sales does not
    staff_names = {d["function"]["name"] for d in tools.tool_defs(["create_task", "update_task_status", "add_task_comment", "adjust_stock"])}
    assert "adjust_stock" in staff_names
    assert "adjust_stock" not in {d["function"]["name"] for d in tools.tool_defs(["create_lead", "move_deal"])}


def test_payroll_tool():
    # payroll_summary READ tool — default month omitted
    path, q = tools.READ["payroll_summary"][1]({})
    assert path == "/hr/payroll/summary" and q == {"month": None}
    # explicit month
    path2, q2 = tools.READ["payroll_summary"][1]({"month": "2026-12"})
    assert q2["month"] == "2026-12"


def test_deliveries_tool():
    path, q = tools.READ["list_deliveries"][1]({"status": "in_transit"})
    assert path == "/deliveries" and q["status"] == "in_transit" and q["limit"] == 30
    # no status → passes None (filtered server-side)
    _, q2 = tools.READ["list_deliveries"][1]({})
    assert q2["status"] is None
    # enum is complete
    statuses = tools.READ["list_deliveries"][0]["function"]["parameters"]["properties"]["status"]["enum"]
    assert "delivered" in statuses and "failed" in statuses


def test_list_proposals_tool():
    path, q = tools.READ["list_proposals"][1]({"status": "sent"})
    assert path == "/proposals" and q["status"] == "sent" and q["limit"] == 30
    # no filters → passes None values
    _, q2 = tools.READ["list_proposals"][1]({})
    assert q2["status"] is None and q2["customer_id"] is None
    # enum covers all proposal statuses
    statuses = tools.READ["list_proposals"][0]["function"]["parameters"]["properties"]["status"]["enum"]
    assert "draft" in statuses and "converted" in statuses and "accepted" in statuses


def test_create_proposal_action():
    defn = tools.ACTIONS["create_proposal"]["function"]
    assert "title" in defn["parameters"]["required"]
    assert "items" in defn["parameters"]["required"]
    # items array requires description, quantity, unit_price
    item_props = defn["parameters"]["properties"]["items"]["items"]["required"]
    assert "description" in item_props and "unit_price" in item_props

"""Tool routing per question + the prompt-token budget that keeps a two-step question under Groq's 8k TPM."""
import asyncio
import json
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from app import agent as agent_loop
from app import llm, main, router, tools

H = {"x-agent-key": "k" * 32}
client = TestClient(main.app)
BIZ = "02bd3679-918a-4bc4-9508-856f4738a51c"
BUDGET = 2500  # prompt tokens per call


@pytest.fixture(autouse=True)
def env(monkeypatch):
    monkeypatch.setenv("AI_AGENT_KEY", "k" * 32)
    monkeypatch.setenv("GROQ_API_KEY", "test")
    monkeypatch.setattr(tools, "API_URL", "https://api.example.test/api/v1")


def body(**over):
    b = {"question": "What were my biggest expenses this month?", "business": {"name": "شركة النيل للتجارة", "currency": "EGP"},
         "business_id": BIZ, "token": "t" * 40, "role": "owner", "today": "2026-12-21",
         "allowed_actions": ["create_invoice", "record_expense", "record_payment", "send_payment_reminder", "create_task",
                             "schedule_follow_up", "create_lead", "set_budget", "decide_leave", "reply_to_chat", "adjust_stock"]}
    b.update(over)
    return b


def call(name, args, id_="c1"):
    return {"id": id_, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}


def estimate_tokens(messages, tool_defs) -> int:
    """Conservative estimate. Calibrated live on 2026-12-21: a first call of 3,248 JSON chars was billed 731 prompt
    tokens by Groq (4.4 chars/token), so 4 chars/token for Latin text over-counts a little; Arabic at 1.6 chars/token."""
    text = json.dumps(messages, ensure_ascii=False) + json.dumps(tool_defs, ensure_ascii=False)
    arabic = sum(1 for ch in text if "\u0600" <= ch <= "\u06FF")
    return int((len(text) - arabic) / 4 + arabic / 1.6)


def scripted(monkeypatch, replies):
    seen = []

    async def fake(messages, usage, **kw):
        seen.append({"messages": [dict(m) for m in messages], "tools": kw.get("tools") or []})
        usage.calls += 1
        return replies.pop(0)
    monkeypatch.setattr(llm, "chat", fake)
    return seen


def api(monkeypatch, handler):
    real = httpx.AsyncClient
    monkeypatch.setattr(tools.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))


def names(defs):
    return [d["function"]["name"] for d in defs]


# ── router ──────────────────────────────────────────────────────────────────
@pytest.mark.parametrize("question,areas", [
    ("What were my biggest expenses this month?", ["expenses"]),
    ("مين أكتر عميل عليه فلوس ليا؟", ["invoices", "customers"]),
    ("Who owes me the most?", ["invoices"]),
    ("صرفت كام على الإيجار؟", ["expenses"]),
    ("How much profit did I make in November?", ["reports"]),
    ("الأرباح الشهر ده عاملة إيه؟", ["reports"]),
    ("Which deals are closing this week?", ["sales"]),
    ("عندي كام ليد جديد؟", ["sales"]),
    ("Who is on leave today?", ["team"]),
    ("مين غايب النهارده من الموظفين؟", ["team"]),
    ("What tasks are overdue?", ["invoices", "work"]),
    ("إيه المهام المتأخرة؟", ["invoices", "work"]),  # "late" also means overdue money; both are sent
    ("Which products are low on stock?", ["stock"]),
    ("المخزون فيه إيه ناقص؟", ["stock"]),
    ("Any unread WhatsApp chats?", ["chats"]),
    ("في رسائل واتساب مستنية رد؟", ["chats"]),
])
def test_router_areas(question, areas):
    assert router.areas_for(question) == areas


def test_router_core_default_and_page():
    reads, acts, areas = router.select("hello there")
    assert areas == [] and reads[0] == "business_snapshot" and reads[1:] == router.DEFAULT and acts == []
    assert router.select("how are we doing?", section="hr-attendance")[2] == ["team"]
    assert router.select("and last month?", earlier=["What were my biggest expenses?"])[2] == ["expenses"]


@pytest.mark.parametrize("question,imperative", [
    ("Record an expense of 50 for fuel", True), ("Can you create an invoice for Mona?", True),
    ("How much am I owed and add a follow-up with Mona", True), ("سجل مصروف 50 بنزين", True),
    ("ابعتلي تذكير لأحمد بالفاتورة", True), ("اعمل فاتورة لمنى", True),
    ("What were my biggest expenses this month?", False), ("Can you tell me my sales?", False),
    ("مين أكتر عميل عليه فلوس ليا؟", False), ("Open invoices?", False),
])
def test_actions_only_for_imperatives(question, imperative):
    assert router.wants_action(question) is imperative


def test_actions_follow_area_and_role():
    _, acts, _ = router.select("Record an expense of 50 for fuel", allowed_actions=["record_expense"])
    assert acts == ["record_expense"]
    _, acts, _ = router.select("اعمل فاتورة لمنى", allowed_actions=None)
    assert "create_invoice" in acts and "adjust_stock" not in acts


def test_every_routed_tool_exists():
    for group in list(router.GROUPS.values()) + [router.DEFAULT, router.CORE]:
        assert set(group) <= set(tools.READ)
    for group in list(router.ACTION_GROUPS.values()) + [router.ACTION_DEFAULT]:
        assert set(group) <= set(tools.ACTIONS)
    routed = {t for g in router.GROUPS.values() for t in g} | set(router.DEFAULT) | set(router.CORE)
    assert routed == set(tools.READ)  # every read tool is reachable from some area


# ── budget ──────────────────────────────────────────────────────────────────
def expense_rows(request):
    rows = [{"id": f"e100000{i}-0000-0000-0000-000000000001", "business_id": BIZ, "amount": 1000 + i * 37.5,
             "category": ["Rent", "Salaries", "Marketing", "Utilities"][i % 4], "description": f"Invoice #{i} supplier payment",
             "spent_at": "2026-12-%02d" % (i + 1), "currency": "EGP", "created_at": "2026-12-01T10:00:00Z",
             "updated_at": "2026-12-01T10:00:00Z", "created_by": "u1", "notes": None, "unusual": False} for i in range(30)]
    return httpx.Response(200, json={"success": True, "data": {"data": rows, "pagination": {"total": 30}}})


def debtor_rows(request):
    rows = [{"customer_id": f"c100000{i}-0000-0000-0000-000000000001", "name": f"شركة العميل رقم {i}", "outstanding": 5000 - i * 300,
             "oldest_overdue_days": 40 - i, "overdue_count": 2} for i in range(5)]
    return httpx.Response(200, json={"success": True, "data": rows})


@pytest.mark.parametrize("question,tool,handler", [
    ("What were my biggest expenses this month?", "list_expenses", expense_rows),
    ("مين أكتر عميل عليه فلوس ليا؟", "top_debtors", debtor_rows),
])
def test_two_step_question_fits_the_budget(monkeypatch, question, tool, handler):
    history = [{"role": "user", "content": "How is business this month? " * 20},
               {"role": "assistant", "content": "You invoiced EGP 120,000 and collected EGP 90,000. " * 20}] * 4
    seen = scripted(monkeypatch, [llm.Reply(None, [call(tool, {"from": "2026-12-01", "to": "2026-12-21"})]),
                                  llm.Reply("Answer.\nFOLLOWUPS: a? | b?", [])])
    api(monkeypatch, handler)
    r = client.post("/v1/agent", json=body(question=question, history=history), headers=H).json()
    assert r["tools_used"] == [tool]
    costs = [estimate_tokens(c["messages"], c["tools"]) for c in seen]
    assert len(costs) == 2 and max(costs) <= BUDGET, costs
    assert sum(costs) < 8000 * 0.75  # a read + answer leaves headroom in one minute's 8k
    # the first call sends a handful of tools, not all 65
    assert len(seen[0]["tools"]) <= 12 and "more_tools" in names(seen[0]["tools"])
    # static instructions first (prompt cache), per-business context second
    assert seen[0]["messages"][0]["content"] == agent_loop.SYSTEM
    # history trimmed
    hist = [m for m in seen[0]["messages"] if m["role"] in ("user", "assistant")][:-1]
    assert len(hist) <= agent_loop.HISTORY_TURNS and all(len(m["content"]) <= agent_loop.HISTORY_CHARS for m in hist)
    # bookkeeping fields stripped from the tool result the model reads back
    tool_msg = next(m for m in seen[1]["messages"] if m["role"] == "tool")["content"]
    assert BIZ not in tool_msg and "updated_at" not in tool_msg


def test_all_tools_would_have_blown_the_budget():
    every = [d for d, _ in tools.READ.values()] + list(tools.ACTIONS.values())
    assert estimate_tokens([{"role": "system", "content": agent_loop.SYSTEM}], every) > BUDGET


# ── widening ────────────────────────────────────────────────────────────────
def test_more_tools_widens_once_per_area(monkeypatch):
    seen = scripted(monkeypatch, [
        llm.Reply(None, [call("more_tools", {"area": "stock"})]),
        llm.Reply(None, [call("low_stock", {}, "c2")]),
        llm.Reply("Two products are low.", []),
    ])
    api(monkeypatch, lambda req: httpx.Response(200, json={"success": True, "data": [{"name": "Tea"}, {"name": "Rice"}]}))
    r = client.post("/v1/agent", json=body(question="What were my biggest expenses this month?"), headers=H).json()
    assert "low_stock" not in names(seen[0]["tools"]) and "low_stock" in names(seen[1]["tools"])
    assert [s["tool"] for s in r["steps"] if s["kind"] == "read"] == ["low_stock"]  # more_tools is not a visible step
    assert r["answer"] == "Two products are low."


def test_no_data_answer_without_looking_widens_to_every_read_tool(monkeypatch):
    seen = scripted(monkeypatch, [
        llm.Reply("I don't have access to payroll data.", []),
        llm.Reply("Payroll is EGP 40,000.", []),
    ])
    r = client.post("/v1/agent", json=body(question="hello"), headers=H).json()
    assert len(names(seen[1]["tools"])) > len(names(seen[0]["tools"]))
    assert set(tools.READ) <= set(names(seen[1]["tools"]))
    assert r["answer"] == "Payroll is EGP 40,000."


def test_model_calling_an_unsent_read_tool_still_works(monkeypatch):
    scripted(monkeypatch, [llm.Reply(None, [call("payroll_summary", {})]), llm.Reply("Done.", [])])
    api(monkeypatch, lambda req: httpx.Response(200, json={"success": True, "data": {"net": 1}}))
    r = client.post("/v1/agent", json=body(), headers=H).json()
    assert r["steps"][0]["status"] == "done"


# ── rate limits ─────────────────────────────────────────────────────────────
def groq(monkeypatch, handler):
    real = httpx.AsyncClient
    monkeypatch.setattr(llm.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))


def test_429_that_does_not_fit_the_budget_fails_fast(monkeypatch):
    calls = []

    def handler(request):
        calls.append(json.loads(request.content)["model"])
        return httpx.Response(429, headers={"retry-after": "15"}, text="rate limited")
    groq(monkeypatch, handler)
    started = time.monotonic()
    with pytest.raises(llm.RateLimited) as e:
        asyncio.run(llm.chat([{"role": "user", "content": "hi"}], llm.Usage(), deadline=time.monotonic() + 10))
    assert time.monotonic() - started < 1  # no 15 s wait when only 10 s are left
    assert calls == [llm.MODEL, llm.FALLBACK_MODEL, llm.RESERVE_MODEL] and e.value.retry_after == 15


def test_429_waits_once_when_it_fits(monkeypatch):
    calls = []

    def handler(request):
        calls.append(1)
        if len(calls) <= 2:
            return httpx.Response(429, headers={"retry-after": "0.1"}, text="rate limited")
        return httpx.Response(200, json={"model": llm.MODEL, "usage": {"prompt_tokens": 1200, "completion_tokens": 30,
                                                                       "prompt_tokens_details": {"cached_tokens": 800}},
                                         "choices": [{"message": {"content": "ok"}}]})
    groq(monkeypatch, handler)
    u = llm.Usage()
    assert asyncio.run(llm.chat([{"role": "user", "content": "hi"}], u, deadline=time.monotonic() + 30)).content == "ok"
    assert len(calls) == 3
    assert u.per_call == [{"model": llm.MODEL, "prompt": 1200, "cached": 800, "completion": 30}] and u.cached_tokens == 800


def test_rate_limit_in_a_stream_is_one_busy_error(monkeypatch):
    async def limited(messages, usage, **kw):
        raise llm.RateLimited(30)
    monkeypatch.setattr(llm, "chat", limited)
    text = client.post("/v1/agent/stream", json=body(), headers=H).text
    assert text.count("event: error") == 1
    assert '"code":"ai_busy"' in text and "about a minute" in text

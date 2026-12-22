"""v2 contract: steps, citations, language, reasoning, suggestions, and the SSE stream."""
import asyncio
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from app import agent as agent_loop
from app import llm, main, tools, trace

H = {"x-agent-key": "k" * 32}
client = TestClient(main.app)
TOKEN = "t" * 40
BIZ = "02bd3679-918a-4bc4-9508-856f4738a51c"


@pytest.fixture(autouse=True)
def env(monkeypatch):
    monkeypatch.setenv("AI_AGENT_KEY", "k" * 32)
    monkeypatch.setenv("GROQ_API_KEY", "test")
    monkeypatch.setattr(tools, "API_URL", "https://api.example.test/api/v1")


def body(**over):
    b = {"question": "What were my biggest expenses this month?", "business": {"name": "نايل", "currency": "EGP"},
         "business_id": BIZ, "token": TOKEN, "role": "owner", "today": "2026-12-14"}
    b.update(over)
    return b


def call(name, args, id_="c1"):
    return {"id": id_, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}


def scripted(monkeypatch, replies):
    seen = []

    async def fake(messages, usage, **kw):
        seen.append([dict(m) for m in messages])
        usage.input_tokens += 100
        usage.output_tokens += 20
        usage.calls += 1
        return replies.pop(0)
    monkeypatch.setattr(llm, "chat", fake)
    return seen


def api(monkeypatch, handler):
    real = httpx.AsyncClient
    monkeypatch.setattr(tools.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))


def expenses_api(request: httpx.Request):
    rows = [{"id": f"x{i}", "amount": 100 * i, "category": "Rent", "business_id": BIZ} for i in range(12)]
    return httpx.Response(200, json={"success": True, "data": {"data": rows, "pagination": {"total": 12}}})


def parse_sse(text: str) -> list[tuple[str, dict]]:
    out = []
    for block in text.strip().split("\n\n"):
        ev = next(l[7:] for l in block.splitlines() if l.startswith("event: "))
        data = json.loads(next(l[6:] for l in block.splitlines() if l.startswith("data: ")))
        out.append((ev, data))
    return out


# ── steps / citations / language ────────────────────────────────────────────
def test_english_question_gets_english_trace(monkeypatch):
    scripted(monkeypatch, [
        llm.Reply(None, [call("list_expenses", {"from": "2026-12-01", "to": "2026-12-14", "business_id": BIZ, "token": TOKEN})],
                  reasoning="Need this month's expenses."),
        llm.Reply("Rent is your biggest expense at EGP 1,100.\n\nFOLLOWUPS: How does that compare to last month? | Which category grew most?", []),
    ])
    api(monkeypatch, expenses_api)
    r = client.post("/v1/agent", json=body(), headers=H).json()

    assert r["language"] == "en"
    assert r["answer"] == "Rent is your biggest expense at EGP 1,100."  # follow-up tail stripped
    assert r["suggestions"] == ["How does that compare to last month?", "Which category grew most?"]
    assert [s["kind"] for s in r["steps"]] == ["read", "answer"]
    read = r["steps"][0]
    assert read["tool"] == "list_expenses" and read["status"] == "done" and read["label"] == "Reading your expenses"
    assert read["summary"] == "12 expenses found"
    assert read["input"] == {"from": "2026-12-01", "to": "2026-12-14"}  # no token, no business id
    assert read["id"] == "s1" and read["startedAt"].endswith("Z") and isinstance(read["durationMs"], int)
    assert r["citations"] == [{"id": "page:/app/expenses", "tool": "list_expenses", "title": "Expenses", "href": "/app/expenses"}]
    assert r["reasoning"]["text"] == "Need this month's expenses." and r["reasoning"]["durationMs"] >= 0
    assert r["usage"]["context_window"] == 131072 and r["usage"]["calls"] == 2
    assert len(r["run_id"]) == 36
    # v1 fields unchanged
    assert r["tools_used"] == ["list_expenses"] and r["proposals"] == []
    # nothing secret anywhere in the payload
    dumped = json.dumps(r)
    assert TOKEN not in dumped and BIZ not in dumped


def test_arabic_question_gets_arabic_trace(monkeypatch):
    scripted(monkeypatch, [
        llm.Reply(None, [call("list_expenses", {})]),
        llm.Reply("أكبر مصروف هو الإيجار.\nFOLLOWUPS: مقارنة بالشهر الماضي؟ | مين أكتر فئة زادت؟", []),
    ])
    api(monkeypatch, expenses_api)
    r = client.post("/v1/agent", json=body(question="إيه أكبر مصروفاتي الشهر ده؟"), headers=H).json()
    assert r["language"] == "ar"
    assert r["steps"][0]["label"] == "أراجع مصروفاتك" and r["steps"][0]["summary"] == "المصروفات: 12"
    assert r["steps"][1]["label"] == "أكتب الإجابة"
    assert r["citations"][0]["title"] == "المصروفات"
    assert r["suggestions"] == ["مقارنة بالشهر الماضي؟", "مين أكتر فئة زادت؟"]
    assert r["reasoning"] is None  # the model returned none → nothing invented


def test_english_question_pins_english_even_with_arabic_business(monkeypatch):
    seen = scripted(monkeypatch, [llm.Reply("All good.", [])])
    client.post("/v1/agent", json=body(), headers=H)
    assert seen[0][-1]["role"] == "system" and "English" in seen[0][-1]["content"]


def test_read_errors_are_user_safe(monkeypatch):
    scripted(monkeypatch, [llm.Reply(None, [call("payroll_summary", {})]), llm.Reply("You can't see payroll.", [])])
    api(monkeypatch, lambda req: httpx.Response(403, json={"message": "forbidden"}))
    step = client.post("/v1/agent", json=body(), headers=H).json()["steps"][0]
    assert step["status"] == "error" and step["error"] == {"code": "not_allowed", "message": "Your role can't see this data."}
    assert "summary" not in step


def test_network_failure_in_a_read_does_not_crash_the_run(monkeypatch):
    def boom(request):
        raise httpx.ConnectError("down")
    scripted(monkeypatch, [llm.Reply(None, [call("list_invoices", {})]), llm.Reply("Invoices are unavailable right now.", [])])
    api(monkeypatch, boom)
    r = client.post("/v1/agent", json=body(), headers=H)
    assert r.status_code == 200 and r.json()["steps"][0]["error"]["code"] == "data_unavailable"


def test_action_step_is_prepared_and_disallowed_is_error(monkeypatch):
    scripted(monkeypatch, [
        llm.Reply(None, [call("record_expense", {"amount": 50, "category": "Fuel"}), call("void_invoice", {"invoice_number": "INV-1"}, "c2")]),
        llm.Reply("Prepared the expense — tap Confirm.", []),
    ])
    r = client.post("/v1/agent", json=body(allowed_actions=["record_expense"]), headers=H).json()
    a, b = r["steps"][0], r["steps"][1]
    assert a["kind"] == "action" and a["status"] == "prepared" and a["label"] == "Preparing an expense"
    assert b["status"] == "error" and b["error"]["code"] == "unknown_tool"
    assert [{k: p[k] for k in ("tool", "arguments")} for p in r["proposals"]] == [{"tool": "record_expense", "arguments": {"amount": 50, "category": "Fuel"}}]
    assert r["proposals"][0]["risk"] == "high"  # money: never auto
    assert r["citations"] == []  # actions are not sources


def test_citations_dedupe_by_page():
    c = trace.citations(["list_expenses", "budget_status", "list_invoices"], "en")
    assert [x["href"] for x in c] == ["/app/expenses", "/app/invoices"]


def test_every_read_tool_has_label_and_citation_and_every_action_a_label():
    assert set(tools.READ) <= set(trace.CITATIONS)
    assert set(tools.READ) | set(tools.ACTIONS) <= set(trace.LABELS)
    assert all(href.startswith("/app") for href, _, _ in trace.CITATIONS.values())


def test_sanitize_input_hides_secrets():
    clean = trace.sanitize_input({"search": f"x {TOKEN}", "businessId": BIZ, "api_key": "k", "n": 3, "nested": {"token": "z", "a": 1}}, (TOKEN, BIZ))
    assert clean == {"search": "[hidden]", "n": 3, "nested": {"a": 1}}
    assert trace.sanitize_input({"": "", "status": None, "x": ""}) == {}


def test_summaries():
    assert trace.summarize("list_invoices", {"data": [1]}, "en") == "1 invoice found"
    assert trace.summarize("list_invoices", [], "en") == "No invoices found"
    assert trace.summarize("expenses_by_category", [{"c": 1}], "en") == "1 category found"
    assert trace.summarize("list_deliveries", [{"d": 1}], "en") == "1 delivery found"
    assert trace.summarize("business_snapshot", {"revenue": 5}, "en") == "Data read"
    assert trace.summarize("business_snapshot", {"revenue": 5}, "ar") == "تمت قراءة البيانات"


def test_followups_tail_variants():
    assert trace.split_followups("Hi") == ("Hi", [])
    assert trace.split_followups("Hi\n**FOLLOWUPS:**\n- a one?\n- b two?") == ("Hi", ["a one?", "b two?"])
    assert len(trace.split_followups("Hi\nFOLLOWUPS: aaa | bbb | ccc | ddd")[1]) == 3


def test_run_budget_ends_with_a_safe_answer(monkeypatch):
    async def slow(messages, usage, **kw):
        await asyncio.sleep(10)
    monkeypatch.setattr(llm, "chat", slow)
    monkeypatch.setattr(agent_loop, "_ms_left", lambda deadline: 0.05)  # budget nearly spent
    r = asyncio.run(agent_loop.run(body()))
    assert r["answer"].startswith("That took longer") and r["steps"][-1]["error"]["code"] == "timeout"


def test_run_id_is_taken_from_the_backend():
    rid = "6f1c1f2e-1111-4a4a-8888-123456789abc"
    events = []

    async def go():
        async for e in agent_loop.run_events({**body(run_id=rid), "question": "?"}):
            events.append(e)
            break
    asyncio.run(go())
    assert events[0] == ("run", {"runId": rid, "language": "en"})


# ── stream ──────────────────────────────────────────────────────────────────
def test_stream_event_order(monkeypatch):
    scripted(monkeypatch, [
        llm.Reply(None, [call("list_expenses", {}), call("record_expense", {"amount": 5, "category": "Tea"}, "c2")], reasoning="Look first."),
        llm.Reply("Rent is the biggest.\nFOLLOWUPS: Show last month?", []),
    ])
    api(monkeypatch, expenses_api)
    r = client.post("/v1/agent/stream", json=body(), headers=H)
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
    assert r.headers["cache-control"] == "no-cache, no-transform" and r.headers["x-accel-buffering"] == "no"
    ev = parse_sse(r.text)
    names = [e for e, _ in ev]
    assert names == ["run", "reasoning", "step", "step", "proposal", "step", "step", "answer", "done"]
    assert ev[2][1]["status"] == "running" and ev[3][1]["status"] == "done" and ev[2][1]["id"] == ev[3][1]["id"]
    assert ev[4][1] == {"tool": "record_expense", "arguments": {"amount": 5, "category": "Tea"}, "stepId": "s2", "autonomy": "approve", "risk": "high"}
    assert ev[5][1]["status"] == "prepared"
    assert ev[7][1] == {"delta": "Rent is the biggest."}
    done = ev[-1][1]
    assert done["answer"] == "Rent is the biggest." and done["suggestions"] == ["Show last month?"]
    assert done["run_id"] == ev[0][1]["runId"]
    assert TOKEN not in r.text and BIZ not in r.text


def test_stream_provider_failure_is_a_safe_error_event(monkeypatch):
    from fastapi import HTTPException

    async def fail(messages, usage, **kw):
        raise HTTPException(status_code=502, detail="ai_provider_error")
    monkeypatch.setattr(llm, "chat", fail)
    ev = parse_sse(client.post("/v1/agent/stream", json=body(), headers=H).text)
    assert [e for e, _ in ev] == ["run", "error"]
    assert ev[1][1] == {"code": "ai_busy", "message": "Raqimo AI is busy right now. Try again in a moment."}


def test_stream_unexpected_failure_has_no_stack(monkeypatch):
    async def fail(messages, usage, **kw):
        raise RuntimeError("secret internals at /srv/app.py line 3")
    monkeypatch.setattr(llm, "chat", fail)
    text = client.post("/v1/agent/stream", json=body(), headers=H).text
    assert "event: error" in text and "agent_error" in text and "internals" not in text and "Traceback" not in text


def test_stream_requires_key():
    assert client.post("/v1/agent/stream", json=body()).status_code == 401


def test_tool_use_failed_is_retried_once(monkeypatch):
    calls = []

    def handler(request: httpx.Request):
        calls.append(1)
        if len(calls) == 1:
            return httpx.Response(400, json={"error": {"code": "tool_use_failed", "message": "attempted to call tool 'x<|channel|>commentary'"}})
        return httpx.Response(200, json={"model": "openai/gpt-oss-120b", "usage": {"prompt_tokens": 5, "completion_tokens": 2},
                                         "choices": [{"message": {"content": "ok", "reasoning": "  think  "}}]})
    real = httpx.AsyncClient
    monkeypatch.setattr(llm.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    reply = asyncio.run(llm.chat([{"role": "user", "content": "hi"}], llm.Usage(), tools=[tools.READ["low_stock"][0]]))
    assert len(calls) == 2 and reply.content == "ok" and reply.reasoning == "think"

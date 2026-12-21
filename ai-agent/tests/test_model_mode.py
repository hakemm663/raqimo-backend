"""The chat's model menu, reasoning effort and Ask/Act mode, as the agent honours them."""
import asyncio
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from app import llm, main, tools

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
    b = {"question": "Record an expense of 500 for rent", "business": {"name": "Nile", "currency": "EGP"},
         "business_id": BIZ, "token": TOKEN, "role": "owner", "today": "2026-12-14"}
    b.update(over)
    return b


def capture(monkeypatch):
    seen: list[dict] = []

    async def fake(messages, usage, **kw):
        seen.append(kw)
        usage.model = kw.get("model") or llm.MODEL
        usage.calls += 1
        return llm.Reply("Done.", [])
    monkeypatch.setattr(llm, "chat", fake)
    return seen


def fake_groq(monkeypatch, handler):
    real = httpx.AsyncClient
    monkeypatch.setattr(llm.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))


def ok(model):
    return httpx.Response(200, json={"model": model, "usage": {"prompt_tokens": 5, "completion_tokens": 2},
                                     "choices": [{"message": {"content": "ok"}}]})


# ── model ───────────────────────────────────────────────────────────────────
def test_picked_model_is_used_and_reported(monkeypatch):
    seen = capture(monkeypatch)
    r = client.post("/v1/agent", json=body(model=llm.FALLBACK_MODEL), headers=H)
    assert r.status_code == 200
    assert seen[0]["model"] == llm.FALLBACK_MODEL
    assert r.json()["usage"]["model"] == llm.FALLBACK_MODEL


def test_auto_uses_the_default_model(monkeypatch):
    seen = capture(monkeypatch)
    assert client.post("/v1/agent", json=body(), headers=H).status_code == 200
    assert seen[0]["model"] is None  # llm.chat then uses MODEL


@pytest.mark.parametrize("bad", ["gpt-4o", "openai/gpt-oss-120b; drop", "llama-3.3-70b-versatile"])
def test_unknown_model_is_refused(monkeypatch, bad):
    capture(monkeypatch)
    assert client.post("/v1/agent", json=body(model=bad), headers=H).status_code == 422


@pytest.mark.parametrize("picked", ["openai/gpt-oss-120b", "openai/gpt-oss-20b"])
def test_rate_limited_pick_falls_back_to_the_other_model(monkeypatch, picked):
    monkeypatch.setattr(llm, "MODEL", "openai/gpt-oss-120b")
    monkeypatch.setattr(llm, "FALLBACK_MODEL", "openai/gpt-oss-20b")
    tried: list[str] = []

    def handler(request: httpx.Request):
        m = json.loads(request.content)["model"]
        tried.append(m)
        return httpx.Response(429, headers={"retry-after": "60"}, json={}) if m == picked else ok(m)
    fake_groq(monkeypatch, handler)
    usage = llm.Usage()
    reply = asyncio.run(llm.chat([{"role": "user", "content": "hi"}], usage, model=picked))
    assert reply.content == "ok"
    assert tried[0] == picked and tried[1] != picked
    assert usage.model == tried[1]  # usage.model shows the model that answered


# ── effort ──────────────────────────────────────────────────────────────────
@pytest.mark.parametrize("effort,sent", [(None, "low"), ("low", "low"), ("medium", "medium"), ("high", "high")])
def test_effort_reaches_groq_as_reasoning_effort(monkeypatch, effort, sent):
    bodies: list[dict] = []

    def handler(request: httpx.Request):
        bodies.append(json.loads(request.content))
        return ok(bodies[-1]["model"])
    fake_groq(monkeypatch, handler)
    asyncio.run(llm.chat([{"role": "user", "content": "hi"}], llm.Usage(), model="openai/gpt-oss-120b", effort=effort))
    assert bodies[0]["reasoning_effort"] == sent


def test_effort_sizes_the_token_room(monkeypatch):
    seen = capture(monkeypatch)
    client.post("/v1/agent", json=body(effort="high"), headers=H)
    assert seen[0]["effort"] == "high" and seen[0]["max_tokens"] == llm.EFFORT_MAX_TOKENS["high"]


def test_unknown_effort_is_refused(monkeypatch):
    capture(monkeypatch)
    assert client.post("/v1/agent", json=body(effort="max"), headers=H).status_code == 422


# ── Ask / Act mode (backend sends allowed_actions=[] for Ask) ────────────────
def names(kw):
    return {t["function"]["name"] for t in kw["tools"] if t.get("type") == "function"}


def test_ask_mode_sends_no_action_tools(monkeypatch):
    seen = capture(monkeypatch)
    client.post("/v1/agent", json=body(allowed_actions=[]), headers=H)
    assert not names(seen[0]) & {"record_expense", "create_invoice", "record_payment"}


def test_act_mode_offers_the_allowed_action(monkeypatch):
    seen = capture(monkeypatch)
    client.post("/v1/agent", json=body(allowed_actions=["record_expense"]), headers=H)
    assert "record_expense" in names(seen[0])

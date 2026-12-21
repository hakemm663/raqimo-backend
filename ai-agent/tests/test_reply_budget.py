"""/v1/reply (social auto-reply): token budget, language, and rate-limit behaviour."""
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from app import llm, main


@pytest.fixture(autouse=True)
def env(monkeypatch):
    monkeypatch.setenv("AI_AGENT_KEY", "k" * 32)
    monkeypatch.setenv("GROQ_API_KEY", "test")


client = TestClient(main.app)
H = {"x-agent-key": "k" * 32}


def req(messages, catalog=None, **over):
    b = {"channel": "whatsapp", "business": {"name": "Nile Foods", "currency": "EGP", "instructions": "x" * 2000},
         "catalog": catalog if catalog is not None else [{"name": "Family meal", "price": 450}],
         "messages": [{"role": r, "text": t} for r, t in messages]}
    b.update(over)
    return b


def big_catalog():
    items = [{"name": f"Item {i}", "price": 10 + i, "description": "d" * 500} for i in range(80)]
    items[63] = {"name": "Chocolate cake", "price": 320, "description": "Rich chocolate cake for 8"}
    items[71] = {"name": "تورتة فراولة", "price": 280, "description": "تورتة فراولة طازة"}
    return items


def prompt_chars(msgs):
    return sum(len(m["content"]) for m in msgs)


def test_static_rules_come_first_for_prompt_caching():
    a = main.to_chat(main.ReplyRequest(**req([("customer", "hi")])))
    b = main.to_chat(main.ReplyRequest(**req([("customer", "عايز اعرف الاسعار")], business={"name": "Other", "currency": "USD"})))
    assert a[0] == b[0] == {"role": "system", "content": main.SALES_RULES}
    assert "Nile Foods" not in main.SALES_RULES


def test_full_catalog_and_history_stay_within_budget():
    long = [("customer" if i % 2 == 0 else "business", "word " * 800) for i in range(29)]
    msgs = main.to_chat(main.ReplyRequest(**req(long + [("customer", "how much is the chocolate cake?")], catalog=big_catalog())))
    # ~1.5k tokens at ~4 chars/token: far below the 8k-per-minute free-tier bucket.
    assert prompt_chars(msgs) < 7500
    ctx = msgs[1]["content"]
    assert "Chocolate cake: 320 EGP" in ctx  # the item asked about is shown first, even from position 63
    assert "more items not listed" in ctx
    assert len([m for m in msgs if m["role"] in ("user", "assistant")]) == main.HISTORY_MESSAGES


def test_arabic_question_picks_the_arabic_item():
    msgs = main.to_chat(main.ReplyRequest(**req([("customer", "بكام التورتة الفراولة؟")], catalog=big_catalog())))
    assert "تورتة فراولة: 280 EGP" in msgs[1]["content"]
    assert "Arabic" in msgs[-1]["content"] and "Egyptian" in msgs[-1]["content"]


@pytest.mark.parametrize("text,lang", [
    ("عامل ايه؟ عايز اعرف سعر الوجبة", "ar"),
    ("3ayez a3raf el se3r kam", "ar"),
    ("Hi, how much is the family meal?", "en"),
])
def test_reply_reports_the_customer_language(monkeypatch, text, lang):
    async def fake(_m, **_kw):
        return {"reply": "ok", "intent": "price", "handoff": False, "confidence": 0.9, "lead": {}}, main.Usage(model="m", input_tokens=1, output_tokens=1)
    monkeypatch.setattr(main, "call_llm", fake)
    r = client.post("/v1/reply", json=req([("customer", text)]), headers=H)
    assert r.status_code == 200 and r.json()["language"] == lang


def test_reply_passes_a_deadline(monkeypatch):
    seen = {}

    async def fake(_m, deadline=None):
        seen["deadline"] = deadline
        return {"reply": "ok", "intent": "other", "handoff": False, "confidence": 0.9, "lead": {}}, main.Usage(model="m", input_tokens=1, output_tokens=1)
    monkeypatch.setattr(main, "call_llm", fake)
    assert client.post("/v1/reply", json=req([("customer", "hi")], deadline_s=12), headers=H).status_code == 200
    assert seen["deadline"] is not None


def test_deadline_out_of_range_is_rejected():
    assert client.post("/v1/reply", json=req([("customer", "hi")], deadline_s=600), headers=H).status_code == 422


def test_rate_limited_groq_answers_503_at_once_without_long_waits(monkeypatch):
    """Both models out of tokens and the retry-after does not fit the reply budget → 503 ai_rate_limited."""
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(json.loads(request.content)["model"])
        return httpx.Response(429, headers={"retry-after": "30"}, json={"error": {"message": "Rate limit reached"}})

    real = httpx.AsyncClient
    monkeypatch.setattr(llm.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    slept = []

    async def no_sleep(s):
        slept.append(s)
    monkeypatch.setattr(llm.asyncio, "sleep", no_sleep)
    r = client.post("/v1/reply", json=req([("customer", "بكام؟")], deadline_s=15), headers=H)
    assert r.status_code == 503 and r.json()["detail"] == "ai_rate_limited"
    assert calls == [llm.MODEL, llm.FALLBACK_MODEL, llm.RESERVE_MODEL]  # main, fallback, reserve, then give up
    assert slept == []  # never waited 30s inside a 15s budget

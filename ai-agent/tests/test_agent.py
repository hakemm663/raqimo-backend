import json

import pytest
from fastapi.testclient import TestClient

from app import main


@pytest.fixture(autouse=True)
def env(monkeypatch):
    monkeypatch.setenv("AI_AGENT_KEY", "k" * 32)
    monkeypatch.setenv("GROQ_API_KEY", "test")


def body(**over):
    b = {
        "channel": "whatsapp",
        "business": {"name": "Nile Foods", "currency": "EGP"},
        "catalog": [{"name": "Family meal", "price": 450}],
        "messages": [{"role": "customer", "text": "بكام الوجبة العائلية؟"}],
    }
    b.update(over)
    return b


def fake_llm(payload, inp=120, out=40):
    async def _call(_messages, **_kw):
        return payload, main.Usage(model="llama-3.3-70b-versatile", input_tokens=inp, output_tokens=out)
    return _call


client = TestClient(main.app)
H = {"x-agent-key": "k" * 32}


def test_rejects_without_key():
    assert client.post("/v1/reply", json=body()).status_code == 401


def test_rejects_wrong_key():
    assert client.post("/v1/reply", json=body(), headers={"x-agent-key": "nope"}).status_code == 401


def test_returns_reply_and_usage(monkeypatch):
    monkeypatch.setattr(main, "call_llm", fake_llm({
        "reply": "الوجبة العائلية بـ 450 جنيه. تحب نوصلها لأي منطقة؟", "intent": "price", "handoff": False,
        "confidence": 0.9, "lead": {"name": None, "interest": "Family meal", "budget": None, "phone": None}}))
    r = client.post("/v1/reply", json=body(), headers=H)
    assert r.status_code == 200
    d = r.json()
    assert d["handoff"] is False and d["intent"] == "price"
    assert d["lead"]["interest"] == "Family meal"
    assert d["usage"] == {"model": "llama-3.3-70b-versatile", "input_tokens": 120, "output_tokens": 40}


def test_hands_off_when_price_not_in_catalog(monkeypatch):
    monkeypatch.setattr(main, "call_llm", fake_llm({
        "reply": "It's 300 EGP today only", "intent": "price", "handoff": False, "confidence": 0.95, "lead": {}}))
    d = client.post("/v1/reply", json=body(), headers=H).json()
    assert d["handoff"] is True and d["confidence"] <= 0.3


def test_complaint_always_hands_off(monkeypatch):
    monkeypatch.setattr(main, "call_llm", fake_llm({
        "reply": "Sorry about that!", "intent": "complaint", "handoff": False, "confidence": 0.9, "lead": {}}))
    assert client.post("/v1/reply", json=body(), headers=H).json()["handoff"] is True


def test_cleans_bad_model_fields(monkeypatch):
    monkeypatch.setattr(main, "call_llm", fake_llm({
        "reply": "Hi!", "intent": "weird", "handoff": False, "confidence": "high", "lead": {"budget": "a lot"}}))
    d = client.post("/v1/reply", json=body(), headers=H).json()
    assert d["intent"] == "other" and d["confidence"] == 0 and d["lead"]["budget"] is None


def test_prompt_contains_only_catalog_prices():
    req = main.ReplyRequest(**body(catalog=[{"name": "Tray", "price": 99.5}, {"name": "Custom cake"}]))
    p = main.build_system_prompt(req)
    assert "Tray: 99.5 EGP" in p and "Custom cake: price on request" in p


def test_parse_fenced_json():
    assert main.parse_model_json('```json\n{"a": 1}\n```') == {"a": 1}


def test_validates_input():
    assert client.post("/v1/reply", json=body(messages=[]), headers=H).status_code == 422


def test_health():
    assert client.get("/health").json()["ok"] is True

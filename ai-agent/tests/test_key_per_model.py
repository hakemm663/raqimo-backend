from app import llm


def test_key_follows_the_picked_model(monkeypatch):
    monkeypatch.setenv("GROQ_API_KEY", "base")
    monkeypatch.setenv("GROQ_RAQIMO_AUTO", "auto-key")
    monkeypatch.setenv("GROQ_RAQIMO_PRO", "pro-key")
    monkeypatch.setenv("GROQ_RAQIMO_FAST", "fast-key")
    assert llm._key(llm.tier_of(llm.MODEL, None)) == "auto-key"
    assert llm._key(llm.tier_of(llm.MODEL, llm.MODEL)) == "pro-key"
    assert llm._key(llm.tier_of(llm.FALLBACK_MODEL, llm.FALLBACK_MODEL)) == "fast-key"
    # a Pro pick that falls back to the Fast model bills the Fast key
    assert llm._key(llm.tier_of(llm.FALLBACK_MODEL, llm.MODEL)) == "fast-key"


def test_missing_tier_key_falls_back_to_base(monkeypatch):
    monkeypatch.setenv("GROQ_API_KEY", "base")
    for k in ("GROQ_RAQIMO_AUTO", "GROQ_RAQIMO_PRO", "GROQ_RAQIMO_FAST"):
        monkeypatch.delenv(k, raising=False)
    assert llm._key("fast") == "base"
    assert llm._key(None) == "base"


def test_reserve_request_drops_gpt_oss_only_params():
    body = {"model": "openai/gpt-oss-120b", "reasoning_effort": "medium", "messages": []}
    out = llm.for_model(body, "qwen/qwen3.8-27b")
    assert out["model"] == "qwen/qwen3.8-27b" and "reasoning_effort" not in out
    assert body["reasoning_effort"] == "medium"  # original untouched
    assert llm.for_model(body, "openai/gpt-oss-20b")["reasoning_effort"] == "medium"

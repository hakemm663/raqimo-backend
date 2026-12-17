"""Groq (OpenAI-compatible) client with tool calling and robust JSON output."""
from __future__ import annotations

import json
import logging
import os
import re
from dataclasses import dataclass, field

import httpx
from fastapi import HTTPException

GROQ_BASE_URL = os.getenv("GROQ_BASE_URL", "https://api.groq.com/openai/v1")
# llama-3.3-70b-versatile was shut down on Groq on 2026-08-16; gpt-oss-120b is Groq's replacement.
MODEL = os.getenv("AGENT_MODEL", "openai/gpt-oss-120b")
# Vision-capable model for receipt photos (Groq renames these; override with env).
VISION_MODEL = os.getenv("AGENT_VISION_MODEL", "qwen/qwen3.8-27b")
TIMEOUT_S = float(os.getenv("AGENT_TIMEOUT_S", "25"))
log = logging.getLogger("raqimo.llm")


@dataclass
class Usage:
    model: str = MODEL
    input_tokens: int = 0
    output_tokens: int = 0
    calls: int = 0

    def add(self, body: dict) -> None:
        u = body.get("usage") or {}
        self.model = body.get("model", self.model)
        self.input_tokens += int(u.get("prompt_tokens", 0))
        self.output_tokens += int(u.get("completion_tokens", 0))
        self.calls += 1

    def dict(self) -> dict:
        return {"model": self.model, "input_tokens": self.input_tokens, "output_tokens": self.output_tokens, "calls": self.calls}


@dataclass
class Reply:
    content: str | None
    tool_calls: list[dict] = field(default_factory=list)


def _key() -> str:
    key = os.getenv("GROQ_API_KEY", "")
    if not key:
        raise HTTPException(status_code=503, detail="ai_not_configured")
    return key


async def chat(messages: list[dict], usage: Usage, *, tools: list[dict] | None = None, json_mode: bool = False,
               max_tokens: int = 900, temperature: float = 0.2, model: str | None = None) -> Reply:
    body: dict = {"model": model or MODEL, "messages": messages, "temperature": temperature, "max_tokens": max_tokens}
    if tools:
        body["tools"] = tools
        body["tool_choice"] = "auto"
    if json_mode:
        body["response_format"] = {"type": "json_object"}
    if str(body["model"]).startswith("openai/gpt-oss"):
        body["reasoning_effort"] = "low"  # reasoning tokens count against max_tokens
    async with httpx.AsyncClient(timeout=TIMEOUT_S) as client:
        r = await client.post(f"{GROQ_BASE_URL}/chat/completions", headers={"Authorization": f"Bearer {_key()}"}, json=body)
        # Groq rejects json_object replies it cannot validate (json_validate_failed). Retry once in
        # free text with more room and parse the JSON ourselves.
        if r.status_code == 400 and json_mode:
            body.pop("response_format", None)
            body["max_tokens"] = max_tokens * 2
            body["messages"] = messages + [{"role": "system", "content": "Reply with ONE valid JSON object only. No prose, no code fences."}]
            r = await client.post(f"{GROQ_BASE_URL}/chat/completions", headers={"Authorization": f"Bearer {_key()}"}, json=body)
    if r.status_code >= 400:
        # Groq's error body names the cause (model_not_found, rate limit…); it never echoes the key.
        log.error("groq %s model=%s: %s", r.status_code, body["model"], r.text[:300])
        raise HTTPException(status_code=502, detail="ai_provider_error")
    data = r.json()
    usage.add(data)
    msg = data["choices"][0]["message"]
    return Reply(content=msg.get("content"), tool_calls=msg.get("tool_calls") or [])


def parse_json(text: str | None) -> dict:
    """Parse a JSON object from model text (tolerates code fences and leading prose)."""
    if not text:
        raise ValueError("empty")
    t = re.sub(r"^```(?:json)?|```$", "", text.strip(), flags=re.MULTILINE).strip()
    try:
        return json.loads(t)
    except json.JSONDecodeError:
        start, end = t.find("{"), t.rfind("}")
        if start == -1 or end <= start:
            raise
        return json.loads(t[start:end + 1])

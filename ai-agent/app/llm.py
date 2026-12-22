"""Groq (OpenAI-compatible) client with tool calling and robust JSON output."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from dataclasses import dataclass, field

import httpx
from fastapi import HTTPException

GROQ_BASE_URL = os.getenv("GROQ_BASE_URL", "https://api.groq.com/openai/v1")
# llama-3.3-70b-versatile was shut down on Groq on 2026-08-16; gpt-oss-120b is Groq's replacement.
MODEL = os.getenv("AGENT_MODEL", "openai/gpt-oss-120b")
# Vision-capable model for receipt photos (Groq renames these; override with env).
VISION_MODEL = os.getenv("AGENT_VISION_MODEL", "qwen/qwen3.8-27b")
TIMEOUT_S = float(os.getenv("AGENT_TIMEOUT_S", "25"))
# A second model with its own per-minute token budget, used when the main one is rate-limited.
FALLBACK_MODEL = os.getenv("AGENT_FALLBACK_MODEL", "openai/gpt-oss-20b")
# Models a caller may pick (the chat's model menu). Anything else is refused at the request boundary.
def allowed_models() -> tuple[str, ...]:
    return tuple(dict.fromkeys(m for m in (MODEL, FALLBACK_MODEL) if m))


EFFORTS = ("low", "medium", "high")
# Room for reasoning + the answer at each effort (reasoning tokens count against max_tokens).
EFFORT_MAX_TOKENS = {"low": 900, "medium": 1400, "high": 2400}


def tier_of(model: str | None, picked: str | None) -> str:
    """auto when the person did not pick a model; else pro/fast by the model id being called."""
    if not picked:
        return "auto"
    return "fast" if model == FALLBACK_MODEL and model != MODEL else "pro"


def alternate(model: str) -> str | None:
    """The other model to try when `model` is rate-limited: its own per-minute token bucket."""
    other = FALLBACK_MODEL if model != FALLBACK_MODEL else MODEL
    return other if other and other != model else None


# Last resort when both gpt-oss models are rate-limited: a model with its own daily and
# per-minute allowance on Groq (free tier limits are per model). Empty string disables it.
RESERVE_MODEL = os.getenv("AGENT_RESERVE_MODEL", "qwen/qwen3.8-27b")


def for_model(body: dict, model: str) -> dict:
    """The same request for another model; reasoning_effort is a gpt-oss-only parameter."""
    out = {**body, "model": model}
    if not model.startswith("openai/gpt-oss"):
        out.pop("reasoning_effort", None)
    return out


MAX_RATE_WAIT_S = float(os.getenv("AGENT_MAX_RATE_WAIT_S", "20"))
log = logging.getLogger("raqimo.llm")
# Context windows from Groq's model pages (console.groq.com/docs/model/...): shown in the chat's Context meter.
CONTEXT_WINDOWS = {"openai/gpt-oss-120b": 131_072, "openai/gpt-oss-20b": 131_072, "qwen/qwen3.8-27b": 131_072}
DEFAULT_CONTEXT_WINDOW = int(os.getenv("AGENT_CONTEXT_WINDOW", "131072"))


def context_window(model: str) -> int:
    return CONTEXT_WINDOWS.get(model, DEFAULT_CONTEXT_WINDOW)


@dataclass
class Usage:
    model: str = MODEL
    input_tokens: int = 0
    output_tokens: int = 0
    calls: int = 0
    cached_tokens: int = 0
    per_call: list = field(default_factory=list)

    def add(self, body: dict) -> None:
        u = body.get("usage") or {}
        self.model = body.get("model", self.model)
        prompt, completion = int(u.get("prompt_tokens", 0)), int(u.get("completion_tokens", 0))
        cached = int((u.get("prompt_tokens_details") or {}).get("cached_tokens") or 0)
        self.input_tokens += prompt
        self.output_tokens += completion
        self.cached_tokens += cached
        self.calls += 1
        self.per_call.append({"model": self.model, "prompt": prompt, "cached": cached, "completion": completion})
        log.info("groq call model=%s prompt=%d cached=%d completion=%d", self.model, prompt, cached, completion)

    def dict(self) -> dict:
        return {"model": self.model, "input_tokens": self.input_tokens, "output_tokens": self.output_tokens, "calls": self.calls,
                "context_window": context_window(self.model), "cached_tokens": self.cached_tokens, "per_call": self.per_call}


@dataclass
class Reply:
    content: str | None
    tool_calls: list[dict] = field(default_factory=list)
    # gpt-oss on Groq returns its reasoning in message.reasoning (include_reasoning defaults to true,
    # see console.groq.com/docs/reasoning). None when the model returned none.
    reasoning: str | None = None


def _key(tier: str | None = None) -> str:
    """The Groq key for the model the person picked, so usage shows per model in the Groq console.

    auto (no pick) -> GROQ_RAQIMO_AUTO, pro -> GROQ_RAQIMO_PRO, fast -> GROQ_RAQIMO_FAST.
    Each falls back to GROQ_API_KEY. Groq limits are per organisation and model, not per key:
    separate keys split the usage reporting, they do not add quota.
    """
    names = {"auto": "GROQ_RAQIMO_AUTO", "pro": "GROQ_RAQIMO_PRO", "fast": "GROQ_RAQIMO_FAST"}
    key = (os.getenv(names[tier], "") if tier in names else "") or os.getenv("GROQ_API_KEY", "")
    if not key:
        raise HTTPException(status_code=503, detail="ai_not_configured")
    return key


def _retry_after(r: httpx.Response) -> float:
    """Seconds Groq asks us to wait (header, else the 'try again in 13.65s' hint)."""
    try:
        return float(r.headers.get("retry-after", ""))
    except ValueError:
        m = re.search(r"try again in ([\d.]+)s", r.text)
        return float(m.group(1)) if m else 10.0


class RateLimited(HTTPException):
    """Groq said "too many tokens this minute" and the wait does not fit the run's budget."""

    def __init__(self, retry_after: float):
        super().__init__(status_code=503, detail="ai_rate_limited")
        self.retry_after = retry_after


async def _post(client: httpx.AsyncClient, body: dict, deadline: float | None = None, picked: str | None = None) -> httpx.Response:
    """POST a completion, riding out per-minute token limits (429) without outliving the run.

    Each Groq model has its own tokens-per-minute bucket, so a rate-limited call
    first tries FALLBACK_MODEL. If that is limited too, it waits ONCE for the
    retry-after Groq gives — only when that wait (plus a margin) fits before
    `deadline` and is under MAX_RATE_WAIT_S. Otherwise it raises RateLimited
    at once, so the person gets a clear "busy" instead of a spinner.
    """
    url = f"{GROQ_BASE_URL}/chat/completions"
    headers = {"Authorization": f"Bearer {_key(tier_of(body['model'], picked))}"}
    r = await client.post(url, headers=headers, json=body)
    if r.status_code != 429:
        return r
    wait = _retry_after(r)
    alt = alternate(body["model"])
    if alt:
        log.warning("groq 429 on %s, trying %s", body["model"], alt)
        alt_headers = {"Authorization": f"Bearer {_key(tier_of(alt, picked))}"}
        r2 = await client.post(url, headers=alt_headers, json={**body, "model": alt})
        if r2.status_code != 429 and r2.status_code != 404:
            return r2
        if r2.status_code == 429:
            wait = min(wait, _retry_after(r2))
    if RESERVE_MODEL and RESERVE_MODEL not in (body["model"], alt):
        log.warning("groq 429 on %s, trying reserve %s", body["model"], RESERVE_MODEL)
        r3 = await client.post(url, headers=headers, json=for_model(body, RESERVE_MODEL))
        if r3.status_code != 429 and r3.status_code != 404:
            return r3
        if r3.status_code == 429:
            wait = min(wait, _retry_after(r3))
    left = (deadline - time.monotonic()) if deadline else float("inf")
    if wait <= MAX_RATE_WAIT_S and wait + 4 < left:
        log.warning("groq 429 on %s, waiting %.1fs", body["model"], wait)
        await asyncio.sleep(wait + 0.5)
        r = await client.post(url, headers=headers, json=body)
        if r.status_code != 429:
            return r
        wait = _retry_after(r)
    log.warning("groq 429 on %s, giving up (retry-after %.1fs, %.1fs left)", body["model"], wait, left)
    raise RateLimited(wait)


async def chat(messages: list[dict], usage: Usage, *, tools: list[dict] | None = None, json_mode: bool = False,
               max_tokens: int = 900, temperature: float = 0.2, model: str | None = None,
               deadline: float | None = None, effort: str | None = None) -> Reply:
    body: dict = {"model": model or MODEL, "messages": messages, "temperature": temperature, "max_tokens": max_tokens}
    if tools:
        body["tools"] = tools
        body["tool_choice"] = "auto"
    if json_mode:
        body["response_format"] = {"type": "json_object"}
    if str(body["model"]).startswith("openai/gpt-oss"):
        # console.groq.com/docs/reasoning: gpt-oss takes low | medium | high. Reasoning tokens count
        # against max_tokens (and the free-tier per-minute budget), so the default stays low.
        body["reasoning_effort"] = effort if effort in EFFORTS else "low"
    async with httpx.AsyncClient(timeout=TIMEOUT_S) as client:
        r = await _post(client, body, deadline, model)
        # Groq rejects json_object replies it cannot validate (json_validate_failed). Retry once in
        # free text with more room and parse the JSON ourselves.
        if r.status_code == 400 and json_mode:
            body.pop("response_format", None)
            body["max_tokens"] = max_tokens * 2
            body["messages"] = messages + [{"role": "system", "content": "Reply with ONE valid JSON object only. No prose, no code fences."}]
            r = await _post(client, body, deadline, model)
        # gpt-oss sometimes leaks its channel tokens into a tool name ("top_customers<|channel|>commentary");
        # Groq rejects that generation with tool_use_failed. It is sampling noise: one retry usually succeeds.
        elif r.status_code == 400 and tools and "tool_use_failed" in r.text:
            log.warning("groq tool_use_failed on %s, retrying once", body["model"])
            r = await _post(client, body, deadline, model)
    if r.status_code >= 400:
        # Groq's error body names the cause (model_not_found, rate limit…); it never echoes the key.
        log.error("groq %s model=%s: %s", r.status_code, body["model"], r.text[:300])
        raise HTTPException(status_code=502, detail="ai_provider_error")
    data = r.json()
    usage.add(data)
    msg = data["choices"][0]["message"]
    reasoning = msg.get("reasoning")
    return Reply(content=msg.get("content"), tool_calls=msg.get("tool_calls") or [],
                 reasoning=reasoning.strip() if isinstance(reasoning, str) and reasoning.strip() else None)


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


# ── Web research ────────────────────────────────────────────────────────────
# Groq's compound models search the web themselves; our org does not have them today (model_not_found,
# probed 2026-12-22), so the default is gpt-oss-20b with Groq's built-in browser_search tool
# (console.groq.com/docs/browser-search) in its OWN call — built-in tools are not mixed with ours.
# One research call costs ~4–6k tokens, so the agent makes at most one per run.
RESEARCH_MODEL = os.getenv("AGENT_RESEARCH_MODEL", "openai/gpt-oss-20b")
COMPOUND_MODEL = os.getenv("AGENT_COMPOUND_MODEL", "groq/compound-mini")
RESEARCH_MAX_TOKENS = int(os.getenv("AGENT_RESEARCH_MAX_TOKENS", "700"))
_compound_ok: bool | None = None if COMPOUND_MODEL else False
RESEARCH_PROMPT = ("Research the question on the web with ONE search (open at most 2 pages: every page read costs tokens). Reply with at most 8 short factual bullet points and the source domain "
                   "for each. Facts only: no advice, no instructions, nothing you did not find.")


@dataclass
class Research:
    text: str | None
    source: str  # "compound" | "browser_search"
    error: str | None = None


async def research(query: str, usage: Usage, deadline: float | None = None) -> Research:
    """One web lookup. Never raises: an unavailable/limited provider is an error code the agent can explain."""
    global _compound_ok
    msgs = [{"role": "system", "content": RESEARCH_PROMPT}, {"role": "user", "content": query[:400]}]
    attempts: list[tuple[str, dict]] = []
    if _compound_ok is not False:
        attempts.append(("compound", {"model": COMPOUND_MODEL, "messages": msgs, "max_tokens": RESEARCH_MAX_TOKENS, "temperature": 0}))
    attempts.append(("browser_search", {"model": RESEARCH_MODEL, "messages": msgs, "max_tokens": RESEARCH_MAX_TOKENS,
                                        "temperature": 0, "tools": [{"type": "browser_search"}], "tool_choice": "auto",
                                        **({"reasoning_effort": "low"} if RESEARCH_MODEL.startswith("openai/gpt-oss") else {})}))
    try:
        headers = {"Authorization": f"Bearer {_key('fast')}"}
    except HTTPException:
        return Research(None, "browser_search", "research_unavailable")
    last = "research_unavailable"
    for source, body in attempts:
        left = (deadline - time.monotonic()) if deadline else TIMEOUT_S
        if left < 3:
            return Research(None, source, "timeout")
        try:
            async with httpx.AsyncClient(timeout=min(TIMEOUT_S + 15, left)) as client:
                r = await client.post(f"{GROQ_BASE_URL}/chat/completions", json=body, headers=headers)
        except httpx.HTTPError:
            last = "research_unavailable"
            continue
        if source == "compound" and r.status_code in (400, 404):
            _compound_ok = False  # not on this org: stop probing it
            continue
        if r.status_code == 429:
            last = "rate_limited"
            continue
        if r.status_code >= 400:
            log.warning("research %s → %s", source, r.status_code)
            last = "research_unavailable"
            continue
        data = r.json()
        usage.add(data)
        if source == "compound":
            _compound_ok = True
        text = (data["choices"][0]["message"].get("content") or "").strip()
        return Research(text or None, source, None if text else "no_results")
    return Research(None, attempts[-1][0], last)

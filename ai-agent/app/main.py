"""Raqimo AI sales agent — FastAPI service.

The NestJS backend calls this service (never a browser). It reads one social
conversation plus the business's real catalog and returns a reply the backend
may send, a structured read of the lead, and the token usage so the business
sees what the AI costs. The agent never invents prices: it may only quote
catalog items it was given, otherwise it hands off to a human.
"""
from __future__ import annotations

import hmac
import json
import logging
import os
import re
import time
from typing import Literal, Optional

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, field_validator

from . import agent as agent_loop
from . import language
from . import llm
from . import router

MODEL = llm.MODEL
log = logging.getLogger("raqimo.agent")
logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(levelname)s %(name)s: %(message)s")
logging.getLogger("httpx").setLevel(logging.WARNING)  # request lines would add noise to every log

app = FastAPI(title="Raqimo AI Agent", version="2.0.0", docs_url=None, redoc_url=None)


# ── Contract ────────────────────────────────────────────────────────────────
class CatalogItem(BaseModel):
    name: str = Field(max_length=200)
    price: Optional[float] = None
    description: Optional[str] = Field(default=None, max_length=500)


class Business(BaseModel):
    name: str = Field(max_length=200)
    currency: str = Field(default="EGP", max_length=3)
    about: Optional[str] = Field(default=None, max_length=1000)
    instructions: Optional[str] = Field(default=None, max_length=2000)


class ChatMessage(BaseModel):
    role: Literal["customer", "business"]
    text: str = Field(max_length=4096)


class ReplyRequest(BaseModel):
    channel: Literal["whatsapp", "messenger", "instagram"]
    business: Business
    customer_name: Optional[str] = Field(default=None, max_length=200)
    catalog: list[CatalogItem] = Field(default_factory=list, max_length=80)
    messages: list[ChatMessage] = Field(min_length=1, max_length=30)
    # Optional hint from the backend; the agent still decides from the customer's own words.
    language: Optional[Literal["ar", "en"]] = None
    # Seconds the backend can wait for this reply (it answers Meta first, then runs this in the background).
    deadline_s: Optional[float] = Field(default=None, ge=5, le=60)


class LeadRead(BaseModel):
    name: Optional[str] = None
    interest: Optional[str] = None
    budget: Optional[float] = None
    phone: Optional[str] = None


class Usage(BaseModel):
    model: str
    input_tokens: int
    output_tokens: int


class ReplyResponse(BaseModel):
    reply: str
    intent: Literal["buy", "price", "support", "complaint", "greeting", "other"]
    handoff: bool
    handoff_reason: Optional[str] = None
    confidence: float = Field(ge=0, le=1)
    lead: LeadRead
    usage: Usage
    # The language the reply was pinned to ("ar" includes Egyptian Arabic and Franco), or null when unknown.
    language: Optional[Literal["ar", "en"]] = None


# ── Auth: shared key from the backend only ──────────────────────────────────
def require_key(x_agent_key: str = Header(default="")) -> None:
    expected = os.getenv("AI_AGENT_KEY", "")
    if not expected or not hmac.compare_digest(x_agent_key.encode(), expected.encode()):
        raise HTTPException(status_code=401, detail="unauthorized")


# ── Prompt ──────────────────────────────────────────────────────────────────
# Token budget: Groq's free tier allows ~8k tokens per minute per model, shared with
# Ask Raqimo. A webhook reply must fit in ~1.5k prompt tokens, so the catalog,
# instructions and history are trimmed here, and the static rules come FIRST so
# Groq's prompt cache can reuse them across chats (exact-prefix caching).
REPLY_BUDGET_S = float(os.getenv("AGENT_REPLY_BUDGET_S", "20"))
CATALOG_CHARS = 1800
CATALOG_MAX_ITEMS = 25
DESC_CHARS = 140
INSTRUCTIONS_CHARS = 800
HISTORY_MESSAGES = 8
HISTORY_CHARS = 500

SALES_RULES = """You are a business's sales assistant replying to a customer on a messaging app.
RULES
- Reply in the customer's language and dialect (Egyptian Arabic stays Egyptian Arabic). Short: 1–3 sentences, friendly, no emoji spam.
- Never invent prices, discounts, stock, delivery times or policies. Quote only the CATALOG and owner instructions you are given. If the answer is not there, say a teammate will confirm and set handoff=true.
- Set handoff=true when the customer asks for a human, complains, wants to pay/order something custom, or you are unsure.
- Ask one helpful question to move the sale forward (what they need, quantity, area) when appropriate.
- Extract what the customer told you about themselves: name, interest, budget, phone. Use null when unknown. Do not guess.

Return ONLY JSON: {"reply": string, "intent": "buy"|"price"|"support"|"complaint"|"greeting"|"other", "handoff": boolean, "handoff_reason": string|null, "confidence": number 0-1, "lead": {"name": string|null, "interest": string|null, "budget": number|null, "phone": string|null}}"""

_WORD = re.compile(r"[\w\u0600-\u06FF]{3,}")


_AR_PREFIX = re.compile(r"^(?:وال|بال|فال|كال|لل|ال)(?=..)")


def _words(text: str) -> set[str]:
    """Loose word set: Arabic letters folded and the article (ال / بال / وال …) dropped, so "التورتة" matches "تورتة"."""
    return {_AR_PREFIX.sub("", w) for w in _WORD.findall(router.normalize(text))}


def pick_catalog(catalog: list[CatalogItem], said: list[str]) -> tuple[list[CatalogItem], int]:
    """The items the customer is asking about first, then the rest, within CATALOG_CHARS.

    Returns (items to show, how many were left out)."""
    asked = _words(" ".join(said[-3:]))
    def score(item: CatalogItem) -> int:
        return len(asked & _words(f"{item.name} {item.description or ''}"))
    ranked = sorted(catalog, key=score, reverse=True)  # stable: catalog order among equals
    out, used = [], 0
    for item in ranked:
        cost = len(item.name) + len((item.description or "")[:DESC_CHARS]) + 20
        if len(out) >= CATALOG_MAX_ITEMS or (out and used + cost > CATALOG_CHARS):
            break
        out.append(item)
        used += cost
    return out, len(catalog) - len(out)


def build_context(req: ReplyRequest) -> str:
    """The per-business part of the prompt (after the static rules)."""
    b = req.business
    said = [m.text for m in req.messages if m.role == "customer"]
    items, hidden = pick_catalog(req.catalog, said)
    lines = []
    for item in items:
        price = f"{item.price:g} {b.currency}" if item.price is not None else "price on request"
        desc = f" — {item.description[:DESC_CHARS]}" if item.description else ""
        lines.append(f"- {item.name}: {price}{desc}")
    if hidden:
        lines.append(f"(+{hidden} more items not listed: if asked about one, say a teammate will confirm and set handoff=true)")
    catalog = "\n".join(lines) if lines else "(no catalog shared)"
    instructions = (b.instructions or "none")[:INSTRUCTIONS_CHARS]
    about = (b.about or "not provided")[:400]
    return (f'BUSINESS: "{b.name}", replying on {req.channel}.\nAbout: {about}\nOwner instructions: {instructions}\n'
            f"\nCATALOG (the ONLY prices you may quote):\n{catalog}")


def build_system_prompt(req: ReplyRequest) -> str:
    """Rules + business context in one string (kept for callers and tests)."""
    return f"{SALES_RULES}\n\n{build_context(req)}"


def to_chat(req: ReplyRequest) -> list[dict]:
    msgs = [{"role": "system", "content": SALES_RULES}, {"role": "system", "content": build_context(req)}]
    for m in req.messages[-HISTORY_MESSAGES:]:
        msgs.append({"role": "user" if m.role == "customer" else "assistant", "content": m.text[:HISTORY_CHARS]})
    said = [m.text for m in req.messages if m.role == "customer"]
    pin = language.instruction(language.pick(said[-1] if said else None, reversed(said[:-1]), req.language))
    if pin:
        msgs.append({"role": "system", "content": pin})
    return msgs


PRICE_RE = re.compile(r"(\d[\d,]*(?:\.\d+)?)\s*(?:egp|جنيه|ج\.م|le|usd|\$)", re.IGNORECASE)


def quotes_unknown_price(reply: str, catalog: list[CatalogItem]) -> bool:
    """True when the reply mentions a price that is not in the catalog."""
    known = {round(float(i.price), 2) for i in catalog if i.price is not None}
    for raw in PRICE_RE.findall(reply):
        try:
            if round(float(raw.replace(",", "")), 2) not in known:
                return True
        except ValueError:
            continue
    return False


def parse_model_json(text: str) -> dict:
    return llm.parse_json(text)


async def call_llm(messages: list[dict], deadline: float | None = None) -> tuple[dict, Usage]:
    u = llm.Usage()
    reply = await llm.chat(messages, u, json_mode=True, max_tokens=400, temperature=0.3, deadline=deadline)
    try:
        data = llm.parse_json(reply.content)
    except (ValueError, json.JSONDecodeError):
        data = {"reply": "", "handoff": True, "handoff_reason": "unreadable model output"}
    return data, Usage(model=u.model, input_tokens=u.input_tokens, output_tokens=u.output_tokens)


# ── Routes ──────────────────────────────────────────────────────────────────
@app.get("/health")
def health() -> dict:
    return {"ok": True, "model": MODEL, "ai": bool(os.getenv("GROQ_API_KEY"))}


@app.post("/v1/reply", response_model=ReplyResponse, dependencies=[Depends(require_key)])
async def reply(req: ReplyRequest) -> ReplyResponse:
    # One budget for the whole reply: a rate-limited Groq answers 503 ai_rate_limited at once
    # instead of stacking waits, so the backend can leave a draft for a person.
    deadline = time.monotonic() + (req.deadline_s or REPLY_BUDGET_S)
    data, usage = await call_llm(to_chat(req), deadline=deadline)
    text = str(data.get("reply") or "").strip()[:1000]
    intent = data.get("intent") if data.get("intent") in {"buy", "price", "support", "complaint", "greeting", "other"} else "other"
    try:
        confidence = max(0.0, min(1.0, float(data.get("confidence", 0))))
    except (TypeError, ValueError):
        confidence = 0.0
    handoff = bool(data.get("handoff")) or not text or intent == "complaint"
    reason = data.get("handoff_reason")
    if text and quotes_unknown_price(text, req.catalog):
        handoff, confidence, reason = True, min(confidence, 0.3), "quoted a price not in the catalog"
    lead_raw = data.get("lead") or {}
    budget = lead_raw.get("budget")
    try:
        budget = float(budget) if budget is not None else None
    except (TypeError, ValueError):
        budget = None
    lead = LeadRead(
        name=(lead_raw.get("name") or None),
        interest=(lead_raw.get("interest") or None),
        budget=budget,
        phone=(lead_raw.get("phone") or None),
    )
    said = [m.text for m in req.messages if m.role == "customer"]
    lang = language.pick(said[-1] if said else None, reversed(said[:-1]), req.language)
    return ReplyResponse(reply=text, intent=intent, handoff=handoff, handoff_reason=reason,
                         confidence=confidence, lead=lead, usage=usage, language=lang)


# ── Raqimo agent (Ask Raqimo / Agents Hub) ───────────────────────────────────
class HistoryTurn(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(max_length=4000)


class AgentBusiness(BaseModel):
    name: str = Field(max_length=200)
    currency: str = Field(default="EGP", max_length=3)


class AgentRequest(BaseModel):
    question: str = Field(min_length=1, max_length=2000)
    history: list[HistoryTurn] = Field(default_factory=list, max_length=30)
    business: AgentBusiness
    business_id: str = Field(pattern=r"^[0-9a-fA-F-]{36}$")
    token: str = Field(min_length=20, max_length=4096, description="The person's Raqimo session token; used only against RAQIMO_API_URL")
    role: str = Field(default="owner", max_length=20)
    today: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    allowed_actions: Optional[list[str]] = None
    # The app's UI language, used only when the question itself has no letters.
    language: Optional[Literal["ar", "en"]] = None
    # The backend's id for this run (correlates logs and the client's runId). Generated here when absent.
    run_id: Optional[str] = Field(default=None, pattern=r"^[0-9a-fA-F-]{36}$")
    # Seconds the whole run may take; the agent stops and answers before it, so callers never hang.
    deadline_s: Optional[float] = Field(default=None, ge=5, le=290)
    # The app page the person asked from (raqimo-web /app/<section>), a hint for which tools to send.
    page: Optional[str] = Field(default=None, pattern=r"^[a-z0-9-]{1,40}$")
    # The model the person picked ("Raqimo Pro" / "Raqimo Fast"). None = the default (Auto).
    # Only the configured models are accepted; a rate-limited pick still falls back to the other one.
    model: Optional[str] = Field(default=None, max_length=80)
    # gpt-oss reasoning effort the person picked. None = low (the token-budget default).
    effort: Optional[Literal["low", "medium", "high"]] = None

    @field_validator("model")
    @classmethod
    def _known_model(cls, v: Optional[str]) -> Optional[str]:
        if v is not None and v not in llm.allowed_models():
            raise ValueError("unknown model")
        return v


@app.post("/v1/agent", dependencies=[Depends(require_key)])
async def agent(req: AgentRequest) -> dict:
    return await agent_loop.run(req.model_dump())


def sse(event: str, data: dict) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False, separators=(',', ':'))}\n\n"


# Provider/config failures the person can understand; anything else is a generic "busy".
_STREAM_ERRORS = {
    "ai_not_configured": ("ai_unavailable", "Raqimo AI isn't connected yet."),
    "ai_provider_error": ("ai_busy", "Raqimo AI is busy right now. Try again in a moment."),
    "ai_rate_limited": ("ai_busy", "Raqimo AI is at capacity right now. Try again in about a minute."),
}


@app.post("/v1/agent/stream", dependencies=[Depends(require_key)])
async def agent_stream(req: AgentRequest) -> StreamingResponse:
    """The same loop as /v1/agent, as Server-Sent Events: run, step, reasoning, answer, proposal, done | error."""
    body = req.model_dump()

    async def events():
        try:
            async for event, data in agent_loop.run_events(body):
                yield sse(event, data)
        except HTTPException as e:
            code, message = _STREAM_ERRORS.get(str(e.detail), _STREAM_ERRORS["ai_provider_error"])
            yield sse("error", {"code": code, "message": message})
        except Exception:  # never leak a stack trace into the stream
            log.exception("agent stream failed run_id=%s", body.get("run_id"))
            yield sse("error", {"code": "agent_error", "message": _STREAM_ERRORS["ai_provider_error"][1]})

    return StreamingResponse(events(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})


class CompleteRequest(BaseModel):
    messages: list[dict] = Field(min_length=1, max_length=40)
    json_mode: bool = Field(default=False, alias="json")
    max_tokens: int = Field(default=900, ge=50, le=4000)
    vision: bool = False


@app.post("/v1/complete", dependencies=[Depends(require_key)])
async def complete(req: CompleteRequest) -> dict:
    return await agent_loop.complete({"messages": req.messages, "json": req.json_mode, "max_tokens": req.max_tokens, "vision": req.vision})

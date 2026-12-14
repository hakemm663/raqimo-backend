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
import os
import re
from typing import Literal, Optional

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

GROQ_BASE_URL = os.getenv("GROQ_BASE_URL", "https://api.groq.com/openai/v1")
MODEL = os.getenv("AGENT_MODEL", "llama-3.3-70b-versatile")
TIMEOUT_S = float(os.getenv("AGENT_TIMEOUT_S", "12"))

app = FastAPI(title="Raqimo AI Agent", version="1.0.0", docs_url=None, redoc_url=None)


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


# ── Auth: shared key from the backend only ──────────────────────────────────
def require_key(x_agent_key: str = Header(default="")) -> None:
    expected = os.getenv("AI_AGENT_KEY", "")
    if not expected or not hmac.compare_digest(x_agent_key.encode(), expected.encode()):
        raise HTTPException(status_code=401, detail="unauthorized")


# ── Prompt ──────────────────────────────────────────────────────────────────
def build_system_prompt(req: ReplyRequest) -> str:
    b = req.business
    lines = []
    for item in req.catalog:
        price = f"{item.price:g} {b.currency}" if item.price is not None else "price on request"
        desc = f" — {item.description}" if item.description else ""
        lines.append(f"- {item.name}: {price}{desc}")
    catalog = "\n".join(lines) if lines else "(no catalog shared)"
    return f"""You are the sales assistant of "{b.name}", replying on {req.channel}.
About the business: {b.about or "not provided"}
Owner instructions: {b.instructions or "none"}

CATALOG (the ONLY prices you may quote):
{catalog}

RULES
- Reply in the customer's language and dialect (Egyptian Arabic stays Egyptian Arabic). Short: 1–3 sentences, friendly, no emojis spam.
- Never invent prices, discounts, stock, delivery times or policies. If the answer is not in the catalog or instructions, say a teammate will confirm and set handoff=true.
- Set handoff=true when the customer asks for a human, complains, wants to pay/order something custom, or you are unsure.
- Ask one helpful question to move the sale forward (what they need, quantity, area) when appropriate.
- Extract what the customer told you about themselves: name, interest, budget, phone. Use null when unknown. Do not guess.

Return ONLY JSON: {{"reply": string, "intent": "buy"|"price"|"support"|"complaint"|"greeting"|"other", "handoff": boolean, "handoff_reason": string|null, "confidence": number 0-1, "lead": {{"name": string|null, "interest": string|null, "budget": number|null, "phone": string|null}}}}"""


def to_chat(req: ReplyRequest) -> list[dict]:
    msgs = [{"role": "system", "content": build_system_prompt(req)}]
    for m in req.messages[-20:]:
        msgs.append({"role": "user" if m.role == "customer" else "assistant", "content": m.text})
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
    text = text.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?|```$", "", text, flags=re.MULTILINE).strip()
    return json.loads(text)


async def call_llm(messages: list[dict]) -> tuple[dict, Usage]:
    key = os.getenv("GROQ_API_KEY", "")
    if not key:
        raise HTTPException(status_code=503, detail="ai_not_configured")
    async with httpx.AsyncClient(timeout=TIMEOUT_S) as client:
        r = await client.post(
            f"{GROQ_BASE_URL}/chat/completions",
            headers={"Authorization": f"Bearer {key}"},
            json={"model": MODEL, "messages": messages, "temperature": 0.3, "max_tokens": 400,
                  "response_format": {"type": "json_object"}},
        )
    if r.status_code >= 400:
        raise HTTPException(status_code=502, detail="ai_provider_error")
    body = r.json()
    usage = body.get("usage") or {}
    content = body["choices"][0]["message"]["content"]
    return parse_model_json(content), Usage(
        model=body.get("model", MODEL),
        input_tokens=int(usage.get("prompt_tokens", 0)),
        output_tokens=int(usage.get("completion_tokens", 0)),
    )


# ── Routes ──────────────────────────────────────────────────────────────────
@app.get("/health")
def health() -> dict:
    return {"ok": True, "model": MODEL, "ai": bool(os.getenv("GROQ_API_KEY"))}


@app.post("/v1/reply", response_model=ReplyResponse, dependencies=[Depends(require_key)])
async def reply(req: ReplyRequest) -> ReplyResponse:
    data, usage = await call_llm(to_chat(req))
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
    return ReplyResponse(reply=text, intent=intent, handoff=handoff, handoff_reason=reason,
                         confidence=confidence, lead=lead, usage=usage)

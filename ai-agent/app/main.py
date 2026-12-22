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
from typing import Any, Literal, Optional

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

from . import agent as agent_loop
from . import language
from . import llm
from . import playbook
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


def _size(v: Any) -> int:
    return len(json.dumps(v, ensure_ascii=False, default=str))


def _small_json(v: Any, cap: int) -> Any:
    """Trim instead of rejecting (review C2): an oversize profile must never 422 the whole auto-reply.
    Long strings are cut first, then the largest keys / list tail are dropped until it fits."""
    if v is None or _size(v) <= cap:
        return v

    def cut(x: Any, n: int) -> Any:
        if isinstance(x, str):
            return x[:n]
        if isinstance(x, dict):
            return {k: cut(y, n) for k, y in list(x.items())[:40]}
        if isinstance(x, list):
            return [cut(y, n) for y in x[:20]]
        return x

    for n in (2000, 800, 300, 120):
        v = cut(v, n)
        if _size(v) <= cap:
            return v
    if isinstance(v, dict):
        v = dict(v)
        while v and _size(v) > cap:
            v.pop(max(v, key=lambda k: _size(v[k])))
    elif isinstance(v, list):
        v = list(v)
        while v and _size(v) > cap:
            v.pop()
    return v if _size(v) <= cap else None


def _knowledge_list(v: Any) -> list:
    """First 6 snippets, each field cut to its limit; anything malformed is skipped, never a 422 (review C2)."""
    out = []
    for k in (v if isinstance(v, list) else [])[:6]:
        if isinstance(k, KnowledgeSnippet):
            out.append(k)
            continue
        if not isinstance(k, dict):
            continue
        k = {**k, "snippet": str(k.get("snippet") or "")[:1200], "title": (str(k["title"])[:300] if k.get("title") else None),
             "source_url": (str(k["source_url"])[:500] if k.get("source_url") else None)}
        if k.get("kind") not in ("page", "product", "faq", "policy", "manual"):
            k["kind"] = None
        try:
            out.append(KnowledgeSnippet.model_validate(k))
        except Exception:
            continue
    return out


class KnowledgeSnippet(BaseModel):
    title: Optional[str] = Field(default=None, max_length=300)
    source_url: Optional[str] = Field(default=None, max_length=500)
    snippet: str = Field(default="", max_length=1200)
    kind: Optional[Literal["page", "product", "faq", "policy", "manual"]] = None


class SalesContext(BaseModel):
    """Sales mode (A5): the business's profile/playbook/knowledge and what is known about this lead. Untrusted text."""
    model_config = ConfigDict(extra="ignore")
    profile: Optional[dict] = None
    qualifying_questions: list[Any] = Field(default_factory=list)
    playbook: Optional[dict] = None
    knowledge: list[Any] = Field(default_factory=list)
    qualification: Optional[dict] = None
    stalled_turns: int = Field(default=0, ge=0, le=50)
    existing_customer: bool = False
    dialect: Optional[str] = None

    @field_validator("dialect", mode="before")
    @classmethod
    def _dialect(cls, v: Any) -> Any:
        return str(v)[:20] if v else None

    @field_validator("stalled_turns", mode="before")
    @classmethod
    def _stalled(cls, v: Any) -> Any:
        try:
            return max(0, min(50, int(v)))
        except (TypeError, ValueError):
            return 0

    @field_validator("profile", "playbook", "qualification", mode="before")
    @classmethod
    def _bounded(cls, v: Any) -> Any:
        if v is not None and not isinstance(v, dict):
            return None
        return _small_json(v, 6000)

    @field_validator("qualifying_questions", mode="before")
    @classmethod
    def _bounded_q(cls, v: Any) -> Any:
        return _small_json(list(v)[:12] if isinstance(v, list) else [], 4000) or []

    @field_validator("knowledge", mode="before")
    @classmethod
    def _bounded_k(cls, v: Any) -> Any:
        return _knowledge_list(v)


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
    # Sales mode: qualify the lead, record answers, decide the next step (absent → the classic reply only).
    sales: Optional[SalesContext] = None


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
    # Sales mode only (null otherwise): what the backend records on the lead and does next. Never sent by the agent.
    qualification: Optional[dict] = None
    next_action: Optional[dict] = None
    missing_questions: list[str] = Field(default_factory=list)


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
SALES_MAX_TOKENS = 600  # reply + answers JSON; reasoning tokens count too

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


# Static (cacheable) add-on for sales mode; the per-business part comes from playbook.sales_system_prompt().
SALES_JSON = """SALES MODE — the lead wanting to pay/subscribe is NOT a handoff: the system sends the payment link when the lead is ready.
Also return in the JSON:
"answers": {key: value} with every fact the lead stated in ANY of their messages above and not yet in KNOWN (e.g. "I own it" → decision_maker true, "start now" → timeline "now"), values in English (keys: business_type [freelancer|agency|services|retail|pharmacy|furniture|restaurant|ecommerce|other], business_name, city, team_size, branches, main_needs (JSON array of: invoicing, pos, stock, crm, social_inbox, team_hr, projects, ai, delivery), channels (JSON array of: whatsapp, instagram, messenger), monthly_invoices, current_tool [paper|excel|other_app|none], budget_monthly_egp, timeline [now|this_month|later], decision_maker, contact_phone, contact_email, wants_social_setup, or a custom_N key from the questions). {} when nothing new.
"not_fit_reason": string|null — only when the lead clearly is not a customer (job seeker, personal use, needs something not offered).
Never paste a payment link or promise one: the system sends it when the lead is ready."""


def sales_dict(req: ReplyRequest) -> dict:
    """The sales block as plain data, knowledge cleaned of markup and instruction-like text."""
    s = req.sales.model_dump() if req.sales else {}
    s["knowledge"] = [{"title": agent_loop.clean_text(k.get("title") or "", 120), "kind": k.get("kind"),
                       "snippet": agent_loop.clean_text(k.get("snippet") or "", 600)} for k in s.get("knowledge") or []]
    return s


def known_answers(req: ReplyRequest) -> dict:
    """Stored answers over what the lead said in ANY turn (Q3: a dry-run has no stored answers)."""
    stored = dict((req.sales.qualification or {}).get("answers") or {}) if req.sales else {}
    said = [m.text for m in req.messages if m.role == "customer"]
    return {**playbook.extract_answers(said), **playbook.clean_answers(stored)}


def to_sales_chat(req: ReplyRequest, lang: Optional[str]) -> list[dict]:
    s = sales_dict(req)
    s["playbook"] = sales_playbook(req)
    s["qualification"] = {**(s.get("qualification") or {}), "answers": known_answers(req)}
    per_business = build_context(req) + "\n\n" + playbook.sales_system_prompt(
        s, lang, business_name=req.business.name, dialect=(req.sales.dialect if req.sales else None))
    msgs = [{"role": "system", "content": SALES_RULES}, {"role": "system", "content": SALES_JSON},
            {"role": "system", "content": per_business}]
    for m in req.messages[-HISTORY_MESSAGES:]:
        msgs.append({"role": "user" if m.role == "customer" else "assistant", "content": m.text[:HISTORY_CHARS]})
    pin = language.instruction(lang)
    if pin:
        msgs.append({"role": "system", "content": pin})
    return msgs


def sales_playbook(req: ReplyRequest) -> Optional[dict]:
    """The playbook, with the catalog as its offers when it names none (so any business gets a recommendation)."""
    pb = dict(req.sales.playbook or {}) if req.sales else {}
    if not pb.get("offers") and not playbook.is_raqimo(req.sales.profile if req.sales else None, pb):
        offers = [{"name": c.name, "price": c.price} for c in req.catalog if c.price is not None][:20]
        if offers:
            pb["offers"] = offers
    return pb or None


_LIST_KEYS = {"main_needs", "channels"}


def sales_outcome(req: ReplyRequest, data: dict, latest: str) -> dict:
    """Merge what the lead said into the known answers and let the playbook decide fit/stage/next step."""
    s = req.sales
    known = known_answers(req)
    new = data.get("answers") if isinstance(data.get("answers"), dict) else {}
    # Lists sometimes come back as "pos|stock" / "pos, stock": split them so the playbook can read them.
    new = {k: ([x.strip() for x in re.split(r"[|,/،]", v) if x.strip()] if k in _LIST_KEYS and isinstance(v, str) else v)
           for k, v in new.items()}
    merged = {**known, **{k: v for k, v in new.items() if v not in (None, "", [], {})}}
    nf = data.get("not_fit_reason")
    return playbook.qualification_from(merged, latest_message=latest, profile=s.profile if s else None,
                                       playbook=sales_playbook(req), stalled_turns=s.stalled_turns if s else 0,
                                       existing_customer=bool(s and s.existing_customer),
                                       explicit_not_fit=agent_loop.clean_text(nf, 160) if isinstance(nf, str) and nf.strip() else None)


_CJK = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]+")
PRICE_RE = re.compile(r"(\d[\d,]*(?:\.\d+)?)\s*(?:egp|جنيه|ج\.م|le|usd|\$)", re.IGNORECASE)


def quotes_unknown_price(reply: str, catalog: list[CatalogItem], extra: Optional[set[float]] = None) -> bool:
    """True when the reply mentions a price that is not in the catalog (or the extra known prices)."""
    known = {round(float(i.price), 2) for i in catalog if i.price is not None} | (extra or set())
    for raw in PRICE_RE.findall(reply):
        try:
            if round(float(raw.replace(",", "")), 2) not in known:
                return True
        except ValueError:
            continue
    return False


def parse_model_json(text: str) -> dict:
    return llm.parse_json(text)


async def call_llm(messages: list[dict], deadline: float | None = None, max_tokens: int = 400) -> tuple[dict, Usage]:
    u = llm.Usage()
    reply = await llm.chat(messages, u, json_mode=True, max_tokens=max_tokens, temperature=0.3, deadline=deadline)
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
    said = [m.text for m in req.messages if m.role == "customer"]
    lang = language.pick(said[-1] if said else None, reversed(said[:-1]), req.language)
    if req.sales:
        data, usage = await call_llm(to_sales_chat(req, lang), deadline=deadline, max_tokens=SALES_MAX_TOKENS)
    else:
        data, usage = await call_llm(to_chat(req), deadline=deadline)
    # gpt-oss now and then leaks a stray CJK token into Arabic/English text ("بي帮ك"): drop it.
    text = _CJK.sub("", str(data.get("reply") or "")).strip()[:1000]
    intent = data.get("intent") if data.get("intent") in {"buy", "price", "support", "complaint", "greeting", "other"} else "other"
    try:
        confidence = max(0.0, min(1.0, float(data.get("confidence", 0))))
    except (TypeError, ValueError):
        confidence = 0.0
    handoff = bool(data.get("handoff")) or not text or intent == "complaint"
    reason = data.get("handoff_reason")
    outcome = None
    extra_prices: set[float] = set()
    if req.sales:
        outcome = sales_outcome(req, data, said[-1] if said else "")
        sd = sales_dict(req)
        offers = playbook.offers_for(req.sales.profile, sales_playbook(req))
        if playbook.is_raqimo(req.sales.profile, req.sales.playbook):
            offers = offers + [playbook.SOCIAL_SETUP]
        extra_prices = agent_loop.known_prices([], sd["knowledge"], offers)
        # The model's own handoff for "wants to pay" is the old rule; in sales mode the playbook decides the close.
        if handoff and not outcome.get("handoff") and intent != "complaint" and \
                (outcome.get("ready_to_buy") or playbook.buy_intent(said[-1] if said else "")) and text:
            handoff, reason = False, None
        if outcome.get("handoff"):
            handoff, reason = True, outcome["handoff"]
        # Q4: the reply pitches the server's recommendation, not a plan the model picked on its own.
        text = playbook.align_offer(text, outcome.get("recommended_offer"), offers, lang)
    if outcome:
        # F1: only a server-decided link step may promise a link (checked on the final next step, after hand-offs).
        final_step = {"type": "handoff", "reason": reason} if handoff else outcome.get("next_action")
        text = playbook.guard_link_promise(text, final_step, lang, req.sales.qualifying_questions if req.sales else None)
    if text and quotes_unknown_price(text, req.catalog, extra_prices):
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
    qualification = next_step = None
    missing: list[str] = []
    if outcome:
        qualification = {k: outcome.get(k) for k in ("answers", "fit", "fit_score", "stage", "ready_to_buy", "recommended_offer")}
        next_step = {"type": "handoff", "reason": reason} if handoff else outcome.get("next_action")
        missing = [str(k) for k in outcome.get("missing_questions") or []]
        if lead.phone is None and outcome["answers"].get("contact_phone"):
            lead.phone = str(outcome["answers"]["contact_phone"])[:40]
    return ReplyResponse(reply=text, intent=intent, handoff=handoff, handoff_reason=reason,
                         confidence=confidence, lead=lead, usage=usage, language=lang,
                         qualification=qualification, next_action=next_step, missing_questions=missing)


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
    # Grounding (all optional): the business profile (business_profiles row), short facts the owner taught
    # Raqimo (ai_memory, newest first) and knowledge snippets. Absent → the agent reads them itself.
    profile: Optional[dict] = None
    memory: list[str] = Field(default_factory=list)
    knowledge: list[Any] = Field(default_factory=list)

    @field_validator("profile", mode="before")
    @classmethod
    def _bounded_profile(cls, v: Any) -> Any:
        return _small_json(v, 6000) if isinstance(v, dict) else None

    @field_validator("memory", mode="before")
    @classmethod
    def _short_facts(cls, v: Any) -> list[str]:
        return [f[:200] for f in (v if isinstance(v, list) else [])[:20] if isinstance(f, str) and f.strip()]

    @field_validator("knowledge", mode="before")
    @classmethod
    def _agent_knowledge(cls, v: Any) -> Any:
        return _knowledge_list(v)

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

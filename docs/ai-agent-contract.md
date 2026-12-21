# Raqimo AI — `/ai/ask` contract v2 (backend ↔ web)

Status: built on `feat/ai-trace-stream`. Backend: `src/modules/ai/` (controller, `ask-contract.ts`,
`agent.client.ts`). Agent: `ai-agent/app/` (`agent.py`, `trace.py`, `main.py`).

Rule: every field is real data from the agent run. Nothing is invented for the UI. When there is no data
the field is empty (`[]`, `null`, `0`) and the UI hides that part.

## 1. `POST /api/v1/ai/ask` (non-streaming, backward compatible)

Request body (`AskDto`, unchanged): `question` (2–1000 chars), `conversationId?`, `locale?: "ar" | "en"`
(UI language — only used when the question has no letters), `section?` (the `/app/<section>` the question was
asked from, `[a-z0-9-]{1,40}`, e.g. `"expenses"` — helps the agent pick tools), `from?`, `to?`, `history?` (legacy).
Chat choices (optional, allowlisted enums — anything else is a 400):
`model?: "auto" | "pro" | "fast"` (auto = agent default; pro = `openai/gpt-oss-120b`, fast = `openai/gpt-oss-20b`;
a rate-limited pick still falls back to the other model, and `usage.model` shows the one that answered),
`effort?: "low" | "medium" | "high"` (Groq `reasoning_effort`; omitted = low; higher costs more tokens),
`mode?: "ask" | "act"` (ask = read-only, the agent gets no action tools and no proposal is prepared; act = default).
Headers: `Authorization: Bearer <supabase jwt>`, `X-Business-Id`.
Roles: owner, admin, accountant, sales, viewer. Throttle: 15/min. Daily plan allowance (`ai_daily_limit`, 429).

Response — v1 fields unchanged:

```ts
type AskResponse =
  | { type: "answer"; answer: string; period; conversationId: string; sources: string[] } & AskV2Extras
  | { type: "proposal"; requiresConfirmation: true; message: string; proposals: Proposal[]; period; conversationId: string; sources: string[] } & AskV2Extras;

interface Proposal { id: string; tool: string; arguments: Record<string, unknown>; summary: string; problems: string[] } // confirm with POST /ai/confirm/:id

interface AskV2Extras {
  runId: string;                 // uuid made by the backend for this run (also sent to the agent; logs carry it)
  language: "ar" | "en";         // language the answer is written in (agent's language.pick())
  steps: AgentStep[];            // ordered, what the agent actually did
  citations: Citation[];         // Raqimo pages behind the data read, de-duplicated by page
  reasoning: { text: string; durationMs: number } | null; // only when Groq returned message.reasoning
  suggestions: string[];         // 0–3 follow-up questions in `language`, written by the model; may be []
  usage: { inputTokens: number; outputTokens: number; totalTokens: number; contextWindow: number; model: string };
}

interface AgentStep {
  id: string;                    // "s1", "s2"… stable within the run
  kind: "read" | "action" | "answer";
  tool?: string;                 // absent on the "answer" step
  label: string;                 // in `language`, e.g. "Reading your expenses" / "أراجع مصروفاتك"
  status: "running" | "done" | "error" | "prepared"; // "running" only appears in the stream
  startedAt: string;             // ISO 8601 UTC
  durationMs: number;
  input?: Record<string, unknown>; // tool arguments; no token / business id / secret-looking keys; empty args dropped
  summary?: string;              // read steps: "12 expenses found" / "المصروفات: 12", "Data read" for non-list results
  error?: { code: string; message: string }; // user-safe; codes below
}

interface Citation { id: string; tool: string; title: string; href: string } // href = in-app path, always starts with "/app"
```

Notes
- `usage` sums every model call in the run; `model` is the model of the last call (may be the fallback
  `openai/gpt-oss-20b` when the main model was rate-limited). `contextWindow` comes from Groq's model page
  (131072 for both gpt-oss models); `0` means an older agent did not report it.
- `reasoning.text` is the model's own reasoning, usually English and short (`reasoning_effort: "low"`),
  even for an Arabic answer. Show it collapsed, labelled as the model's reasoning.
- Step error codes: `not_allowed` (role can't read it), `invalid_arguments`, `data_unavailable`, `timeout`,
  `unknown_tool` (action not allowed for this role), `action_limit` (more than 3 actions in one turn).
- The answer step has `kind: "answer"`; on a run that hit its time budget it has `status: "error"`,
  `error.code: "timeout"`, and `answer` is a short "that took too long" message in `language`.

## 2. `POST /api/v1/ai/ask/stream` — Server-Sent Events

Same body, headers, roles, throttle, daily allowance and metering as `/ai/ask`.

- **Before the stream starts** (validation 400, role 403, allowance/throttle 429, AI not connected 503,
  database timeout 503 `db_timeout`) the response is the normal JSON error body
  `{ statusCode, code, message, requestId, path, timestamp }`. Check `response.ok` and the content type first.
- **Once started**: `200`, `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`,
  `X-Accel-Buffering: no`, `X-Request-Id`. Comment frames `: ping` every 15 s — ignore them.
- It is a POST, so use `fetch` + a stream reader (not `EventSource`). Frames are `event: <name>\ndata: <json>\n\n`.

Events, in order:

| event       | data                                              | when |
|-------------|---------------------------------------------------|------|
| `run`       | `{ runId, language }`                             | first, always |
| `reasoning` | `{ text }`                                        | after a model call that returned reasoning (0..n) |
| `step`      | `AgentStep` with `status: "running"`              | a read starts |
| `step`      | `AgentStep` final (`done` / `error` / `prepared`) | the same `id` again when it finishes; actions and the answer step arrive once, already final |
| `answer`    | `{ delta }`                                       | the answer text, currently ONE chunk (see below) |
| `proposal`  | `Proposal` (with its `id`, ready for confirm)     | after the run, one per prepared action |
| `done`      | the full `/ai/ask` response body                  | last on success |
| `error`     | `{ code, message, requestId }`                    | last on failure; replaces `done` |

Typical success: `run → reasoning → step(running) → step(done) → … → step(answer) → answer → proposal* → done`.

Error codes on the `error` event: `ai_busy` (model provider failed / rate-limited), `ai_timeout` (agent did not
finish in time), `ai_unavailable` (agent not configured), `agent_error`, `internal_error`. `message` is in the
run's language. No stack traces, ever.

Why one `answer` chunk: gpt-oss on Groq writes the final answer in well under a second, so token streaming adds
complexity (tool-call delta assembly, hiding the FOLLOWUPS tail) for little gain. The trace events are what make
the wait visible. The client must still treat `answer` as deltas to append.

The stream never executes an action. Mutations happen only through `POST /ai/confirm/:id`.

## 3. Timeouts (nothing waits forever)

| Layer | Bound |
|---|---|
| Database calls on the ask path | 10 s each (`forUser(token, { timeoutMs })`) → 503 `db_timeout` |
| Usage metering insert | 8 s, then skipped (logged) |
| Agent run budget, `/ai/ask` | `AI_ASK_DEADLINE_S` (default 24 s) — under the web client's 30 s request timeout |
| Agent run budget, stream | `AI_STREAM_DEADLINE_S` (default 55 s) |
| Backend → agent HTTP | budget + 6 s (ask) / + 10 s (stream) → `ai_timeout` |
| Agent → Raqimo API read | ≤ 15 s per read, never raises (step `error`) |

## 3b. Token budget (Groq free tier: 8,000 tokens per minute per model)

A two-step question (read, then answer) must fit in one minute's budget. Per call the agent sends:

- the static instructions first (identical on every call, so Groq's prompt cache serves them; cached tokens do
  not count toward the per-minute limit — console.groq.com/docs/prompt-caching), then the business context;
- only the tools for the question (`ai-agent/app/router.py`): `business_snapshot` plus the areas found from
  English/Egyptian-Arabic keywords and `section` — invoices, customers, expenses, reports, sales, team, work,
  stock, chats; a broad overview set when nothing matches; action tools only when the question asks to do
  something. `more_tools(area)` lets the model widen (max twice); a "no data" answer given without reading
  anything widens to every read tool once;
- the last 4 turns of history (400 chars each); tool results cut to 12 rows / 2,500 chars without
  bookkeeping fields.

Measured live (2026-12-21, prompt tokens per call): English expenses question 731 + 774; Arabic receivables
question 877 + 965. Before: ~5,000 per call. `ai-agent/tests/test_router_budget.py` asserts ≤ 2,500 per call.

Rate limits: on a 429 the agent tries the fallback model, then waits for Groq's `retry-after` once only if it
fits the run's remaining budget; otherwise the run ends with one `ai_busy` error ("at capacity, try again in
about a minute") — never a hang.

## 4. Agent service (`ai-agent/`, internal; `x-agent-key` required)

- `POST /v1/agent` — v1 fields `answer, proposals, tools_used, usage{model,input_tokens,output_tokens,calls}`
  plus `usage.context_window`, `run_id`, `language`, `steps`, `citations`, `reasoning`, `suggestions`
  (steps/citations already in the shape above), and `usage.cached_tokens` / `usage.per_call`
  (`[{model, prompt, cached, completion}]`, internal). Request adds optional `run_id` (uuid), `deadline_s` (5–290)
  and `page` (the section hint).
- `POST /v1/agent/stream` — the same run as SSE: `run, reasoning, step, proposal (raw {tool, arguments, stepId}),
  answer, done (the /v1/agent body) | error {code, message}`. The backend re-maps `run.runId`, replaces raw
  proposals with prepared ones, and re-scrubs every step.

Tool → page map (`ai-agent/app/trace.py` `CITATIONS`, paths are raqimo-web `/app/<section>` from
`src/os/OsApp.tsx`): money snapshot → `/app`; top debtors → `/app/customers`; invoices, recurring invoices, payment reminders → `/app/invoices`;
expenses, expenses by category, unusual expenses, budgets → `/app/expenses`; aging, cash flow, top customers/
products, P&L, ETA readiness → `/app/reports`; customers, statements → `/app/customers`; pipeline →
`/app/crm-overview`; deals → `/app/crm-deals`; follow-ups → `/app/crm-followups`; hot leads, lead sources →
`/app/crm-leads`; proposals → `/app/proposals`; team → `/app/hr-overview`; leave → `/app/hr-leave`; payroll →
`/app/hr-employees`; tasks → `/app/tasks-my`; work overview → `/app/tasks-overview`; projects →
`/app/tasks-projects`; workload → `/app/tasks-workload`; products → `/app/products`; low stock →
`/app/ops-inventory`; orders → `/app/ops-orders`; deliveries → `/app/ops-deliveries`; channels →
`/app/social-channels`; chats → `/app/social-inbox`.

## 5. Language

`language` is decided in code from the person's own words (`ai-agent/app/language.py`), not from the business
data: English question → English answer, step labels, citations' titles, suggestions and error messages; Arabic
(incl. Franco-Arabic) → Arabic. `locale` is only a fallback for questions with no letters.

## 5b. Social auto-reply (`/v1/reply`)

Path: Meta webhook (`POST /api/v1/webhooks/meta`, HMAC-verified) → message stored → **200 to Meta at once**
(Messenger requires a reply within 5 s; Meta retries and finally disables a slow webhook) → AI runs in the
background (`runInBackground` = `waitUntil` from `@vercel/functions` on Vercel; plain promise on a Node server).

- Runs only for text messages when the channel's `ai_mode` is `auto` or `suggest` and the chat is not `ai_paused`.
  Runs for one chat are queued, so a burst of messages gets one answer.
- Request adds `deadline_s` (5–60): the backend gives one AI reply 25 s in total (both attempts) and passes the
  time left. Response adds `language` (`ar` | `en`, Franco and Egyptian Arabic count as `ar`).
- Prompt is token-lean: static rules first (Groq prompt cache), then the business block with at most 25 catalog
  items / 1,800 chars (items the customer named come first; the rest are counted, never quoted), owner
  instructions ≤ 800 chars, last 8 messages × 500 chars. Measured < 7,500 chars for an 80-item catalog.
- `auto` sends only when `confidence ≥ 0.6`, no hand-off and the customer wrote in the last 24 h; AI replies go out
  as a standard response — **never** with the `HUMAN_AGENT` tag (that is for people, up to 7 days). Otherwise
  the reply is a `pending_approval` draft. A hand-off pauses AI for the chat and notifies the team.
- Failures are never silent. `503 ai_rate_limited` (Groq busy after trying the fallback model) is **not retried**;
  network/5xx is retried once inside the budget. Either way the chat gets a `pending_approval` holding reply in
  the customer's language with the reason in `error`, `ai_summary.error` is set (`ai_busy` | `timeout` |
  `agent_unavailable`), and in `auto` mode the team is notified. The manual "Suggest reply" button gets
  `503 { error: 'ai_busy' }` instead.

## 6. Tests

- `ai-agent/tests/test_trace_stream.py` — EN/AR labels and summaries, citations, secret redaction, run budget,
  tool_use_failed retry, exact SSE event order, user-safe stream errors.
- `ai-agent/tests/test_reply_budget.py` — `/v1/reply` prompt size with an 80-item catalog, cache-friendly order,
  catalog item picked from EN/AR words, language (incl. Franco), deadline, 429 → 503 without waiting.
- `src/modules/social/ai-auto-reply.spec.ts` — recorded WhatsApp / Messenger payloads: 200 before the AI
  finishes, auto send, suggest draft, hand-off, AI busy (one call, Arabic holding draft), agent down (one retry,
  English holding draft), AI off / paused, manual suggest → 503.
- `src/modules/ai/ai-stream.spec.ts` — SSE parser (split frames, multi-byte), agent stream client
  (timeouts, non-2xx, truncated stream), `streamAsk` event order and v2 `done` body, error events with
  requestId, controller headers / pre-stream HTTP errors / abort on close, `/ai/ask` v2 shape.

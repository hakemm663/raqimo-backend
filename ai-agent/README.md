# Raqimo AI agent (Python · FastAPI)

The only place Raqimo talks to a language model. The NestJS backend stays the
gateway: it signs people in, enforces plan limits, stores conversations and
pending actions, executes confirmed actions and meters usage. This service is
the brain.

| Endpoint | Used by | What it does |
|---|---|---|
| `POST /v1/agent` | `/ai/ask` (web, mobile, Agents Hub) | Tool-calling loop. Reads Raqimo data through the API **as the signed-in person** (their JWT + business → Postgres RLS), answers, and returns prepared actions. It never writes. |
| `POST /v1/agent/stream` | `/ai/ask/stream` | The same loop as Server-Sent Events (run, step, reasoning, answer, proposal, done / error). Contract: `docs/ai-agent-contract.md`. |
| `POST /v1/complete` | audit, screen notes, invoice parsing, receipt photos | One completion; JSON mode is repaired/retried here. `vision: true` uses the vision model. |
| `POST /v1/reply` | social inbox auto-replies | Sales reply from the catalog with human hand-off. |
| `GET /health` | uptime checks | — |

Every endpoint except `/health` needs the `x-agent-key` header.

**Read tools:** money snapshot, invoices, receivables aging, cash-flow forecast,
top customers/products, expenses (+ by category), customers and statements,
sales pipeline, deals, follow-ups, team today, leave requests, tasks, products,
low stock, social inbox.

**Actions (proposed, confirmed by the person in Raqimo):** create invoice,
record expense/payment, create customer, void/edit invoice, payment reminder,
create lead, change lead status, qualify lead, create/move deal, schedule or
complete a follow-up, log an activity, create a task, approve/reject leave,
reply to a customer chat. The backend limits these by role
(`AiService.allowedActions`) when proposing **and** again on confirm.

## Environment

| Variable | Value |
|---|---|
| `AI_AGENT_KEY` | `openssl rand -hex 32` — the **same** value as the backend's `AI_AGENT_KEY` |
| `GROQ_API_KEY` | console.groq.com → API Keys |
| `RAQIMO_API_URL` | `https://api.raqmio.com/api/v1` — fixed here, never taken from a request |
| `AGENT_MODEL` | optional, default `openai/gpt-oss-120b` |
| `AGENT_VISION_MODEL` | optional, default `qwen/qwen3.8-27b` |
| `AGENT_REPLY_BUDGET_S` | optional, default `20` — `/v1/reply` budget when the backend sends no `deadline_s` |
| `AGENT_RUN_BUDGET_S` | optional, default `40` — a run stops and answers before this (the backend sends a tighter `deadline_s`) |

## Deploy on Vercel (its own project)

1. Vercel → Add New → Project → import `raqimo-backend`, **Root Directory = `ai-agent`**.
2. Framework preset: **FastAPI** (pinned in `vercel.json`; the app is `app/main.py` → `app`).
   Add the variables above. Deploy.
3. In the backend project add `AI_AGENT_URL=https://<agent-project>.vercel.app`
   (no trailing slash) and `AI_AGENT_KEY` (same value), then redeploy the backend.
4. Check: `GET https://api.raqmio.com/api/v1/health` shows `features.ai: true`.

## Run locally (Python 3.12+, same as Vercel)

```
pip install -r requirements.txt -r requirements-dev.txt
AI_AGENT_KEY=... GROQ_API_KEY=... RAQIMO_API_URL=http://localhost:3001/api/v1 uvicorn app.main:app --port 8080
pytest -q
```

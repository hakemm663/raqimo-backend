---
paths:
  - "ai-agent/**"
  - "src/modules/ai/**"
---

Raqimo AI: the NestJS `ai` module is the gateway (auth, plan limits, conversations, pending actions, execution, metering); the Python service in `ai-agent/` (FastAPI) is the only place that talks to a language model (Groq, OpenAI-compatible API). `ai-agent/README.md` documents endpoints, tools and env.

- Key files: `src/modules/ai/ai.controller.ts`, `ai.service.ts` (`ask`, `confirm`, `reject`, `allowedActions`, hub, insights), `agent.client.ts` (`AgentClient`, 45s timeout, `AI_AGENT_URL` + `AI_AGENT_KEY`), `agent-actions.service.ts` (executes confirmed tools through the same domain services the screens use), `ai.dto.ts`; `ai-agent/app/main.py` (`/v1/agent`, `/v1/complete`, `/v1/reply`, `/health`), `agent.py` (tool loop), `tools.py` (read tools + action schemas), `llm.py` (Groq client, model + fallback), `language.py` (reply language).
- Invariant: the agent only READS (through this API with the caller's JWT and business, so RLS applies) and PROPOSES actions. Proposals are stored in `ai_tool_calls` as `pending`; nothing is written from `/ai/ask`. `POST /ai/confirm/:id` claims the row atomically `pending → executing` (only the proposer, only before `expires_at`), so a double-tap cannot run it twice; then `executed` / `failed`. `reject` → `rejected`.
- Roles: `AiService.allowedActions(role)` limits the tools offered when proposing AND is re-checked on confirm. Finance AI (`ai`, reports, payments) is ladder-only (owner/admin/accountant/viewer). Adding a tool = schema in `tools.py`, role entry in `allowedActions`, executor in `agent-actions.service.ts`, a label in the web's `ACTION_LABEL`, tests on both sides.
- Agent auth: every endpoint except `/health` needs `x-agent-key`, compared with `hmac.compare_digest` against `AI_AGENT_KEY` (same value in both services). `RAQIMO_API_URL` is fixed by env, never taken from a request (no SSRF via the agent).
- Language: decided in code from the person's own words (`language.py`) and pinned as the last instruction, because Arabic business data otherwise pulls the model into Arabic. Do not rely on a prompt line alone.
- Models: `AGENT_MODEL` (default `openai/gpt-oss-120b`), `AGENT_FALLBACK_MODEL` (`openai/gpt-oss-20b`), `AGENT_VISION_MODEL`; `AGENT_TIMEOUT_S` 25, `AGENT_MAX_RATE_WAIT_S` 20. Errors must surface as a clear message, never a silent empty answer.
- Secrets: `GROQ_API_KEY` lives only in the agent's env, `AI_AGENT_KEY` in both; never log prompts with personal data or keys.
- Test: `cd ai-agent && python -m pytest` (CI job `ai-agent`, Python 3.13 like the Dockerfile; tests mock the model and the API), `npx jest src/modules/ai` (`ai.service.spec.ts`, `agent-actions.spec.ts`), `npm run typecheck && npm run build`. Locally: agent on port 8101 with `AI_AGENT_URL=http://localhost:8101` in the backend env.

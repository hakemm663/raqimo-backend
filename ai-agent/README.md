# Raqimo AI agent (Python · FastAPI)

Answers leads on WhatsApp, Messenger and Instagram for a business, using only
that business's real catalog. Called by `raqimo-backend` (`POST /v1/reply`,
header `x-agent-key`). Never exposed to browsers.

- Quotes only catalog prices; any other price → `handoff: true`.
- Complaints, requests for a human, or uncertainty → `handoff: true`.
- Returns token usage so Raqimo meters the AI cost per business.

## Run
```
pip install -r requirements-dev.txt
pytest -q
AI_AGENT_KEY=... GROQ_API_KEY=... uvicorn app.main:app --port 8080
```
Deploy: Vercel (this folder as its own project; `api/index.py`) or the Dockerfile.
Then set `AI_AGENT_URL` and `AI_AGENT_KEY` in the backend.

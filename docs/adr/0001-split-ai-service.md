# ADR 1: Split AiService by responsibility

Date: 2026-12-23. Status: accepted.

## Context
`ai.service.ts` had grown to 1,911 lines and nine constructor dependencies. Chat, conversation history, the health check, alerts, voice invoices, proposal preparation and proposal execution shared one class, so every change risked all of them.

## Decision
1. Pin behaviour first. `ai-actions.behaviour.spec.ts` was written and passing against the old class, through one harness that knows the wiring.
2. Then split. Code with no I/O became plain functions (`ai-policy`, `audit-copy`, `proposal-preparer`). Code with I/O became small injectable classes. `AiService` keeps the chat path only.
3. No facade. The controller calls the class that does the work.

## Consequences
- The security boundary is easy to find: `proposal-executor.service.ts` is the only file that runs a confirmed action.
- Tests of one part need one to three dependencies, not nine.
- `agent-actions.service.ts` (1,200 lines) and `social.service.ts` (1,100) are still large. Same method next.

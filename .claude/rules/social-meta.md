---
paths:
  - "src/modules/social/**"
  - "supabase/tests/11_social_meta.sql"
  - "supabase/tests/12_quick_replies.sql"
  - "supabase/tests/14_inbox_assignment_sla.sql"
  - "supabase/tests/15_meta_channel_health.sql"
  - "supabase/tests/16_lead_attribution.sql"
  - "supabase/migrations/*social*.sql"
  - "docs/META_SETUP.md"
---

Social (Meta): WhatsApp Cloud API, Messenger and Instagram inbox, Lead Ads, page posts, ads insights and usage metering. Setup and app review steps: `docs/META_SETUP.md`. The web client is raqimo-web `src/os/social/` (`.claude/rules/social-inbox.md` there).

- Key files: `meta.ts` (config from env, `validSignature`, `signState`/`readState`, `encryptToken`/`decryptToken`, `graph()`, `graphReason`/`needsReconnect`/`friendlyGraphError`, rate card, `PAGE_FIELDS`), `meta-webhook.controller.ts` (`GET`/`POST /webhooks/meta`, `GET /social/meta/callback`), `webhook-parse.ts` (`parseWebhook` → inbound, referrals, statuses, leads, reactions, posts), `social.service.ts` (`ingest`, sending, AI replies, drafts), `meta-connect.service.ts` (OAuth connect, WhatsApp Embedded Signup, channel health probe), `inbox-rules.service.ts` (assignment + SLA rules), `quick-replies.service.ts`, `social.controller.ts`, `social.dto.ts`.
- Webhook invariants: `POST /webhooks/meta` is `@Public() @SkipThrottle()` and checks `X-Hub-Signature-256` (`sha256=` HMAC of the RAW body with `META_APP_SECRET`, `timingSafeEqual`) before reading anything; it needs `rawBody: true` in `src/main.ts`. The verify `GET` compares `hub.verify_token` in constant time. Each event type runs in its own `safe()` so one bad entry never fails the batch, and the handler returns 200 (Meta retries non-2xx). Inbound messages are deduplicated by `external_id` (unique violation `23505` is ignored), so a retried delivery is harmless.
- Service role: the webhook, OAuth callback (after the HMAC-signed `state` is verified and the starter re-checked as owner/admin), token reads after the caller's RLS read succeeded, scheduled posts, usage metering, Embedded Signup and channel health are the only `admin()` users (CLAUDE.md lists them). Anything else uses `forUser(jwt)`.
- Tokens are AES-256-GCM encrypted with `SOCIAL_TOKEN_KEY` in `meta_account_secrets` / `social_channel_secrets` (no client grants). Never return or log a token; never decrypt outside the send path.
- Embedded Signup: exchange the JS-SDK `code` with the exact `redirectUri` the dialog used (sent by the web); register the number with a 6-digit PIN (generated if none, stored encrypted as `pin_enc`). Error 131037 = display name still pending (daily cap on 555 test numbers).
- Messaging windows: WhatsApp outside 24h needs an approved template; Messenger/Instagram 24h–7d only with the HUMAN_AGENT tag (our code `HUMAN_AGENT_CODE = -11` when Meta refuses it). `APP_REVIEW_CODE = -10`: recipient is not an app tester until App Review — per-recipient, not a broken channel. `needsReconnect()` is true only for token/permission/locked/unregistered errors.
- AI replies: on an inbound text, if the channel's `ai_mode` is not `off` and the chat is not `ai_paused`, `runAgent` calls the agent's `POST /v1/reply`. `suggest` stores the reply as an `author: 'ai'`, `status: 'pending_approval'` message; `auto` sends it, and a failed send falls back to `pending_approval` with the error. Approve/discard only touch `pending_approval` AI drafts.
- Channel health: `social_channel_health` RPC (service role) from the daily probe and from a Graph auth failure on send.
- Test: `npx jest src/modules/social` (meta, webhook-native, inbox, sync, lead-attribution, meta-health, quick-replies, production-journey specs), `./supabase/tests/run.sh` for the SQL suites above, `npm run typecheck && npm run build`. Live tests need a Meta test app and registered test recipients; never message real customers.

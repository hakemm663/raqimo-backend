# Connect Meta (WhatsApp · Messenger · Instagram · Pages · Lead Ads)

Raqimo's side is built. These steps link **your** Meta developer app to the backend.
Nothing here goes in the web or mobile app — only in the backend's environment.

## 1. Meta app (developers.facebook.com)
1. Create (or open) a **Business** app. Add products: **WhatsApp**, **Messenger**, **Instagram**, **Facebook Login for Business**, **Webhooks**, **Marketing API**.
2. App settings → Basic: copy **App ID** → `META_APP_ID`, **App secret** → `META_APP_SECRET`.
3. Facebook Login for Business → Configurations → create one with these permissions, copy its id → `META_CONFIG_ID`:
   `business_management, pages_show_list, pages_messaging, pages_manage_metadata, pages_read_engagement, pages_manage_posts, instagram_basic, instagram_manage_messages, instagram_content_publish, leads_retrieval, ads_read, whatsapp_business_management, whatsapp_business_messaging`
   Valid OAuth redirect URI: `https://<API_PUBLIC_URL>/api/v1/social/meta/callback`
4. Webhooks — callback `https://<API_PUBLIC_URL>/api/v1/webhooks/meta`, verify token = `META_VERIFY_TOKEN`. Subscribe:
   - **WhatsApp Business Account**: `messages`
   - **Page**: `messages, messaging_postbacks, message_deliveries, message_reads, leadgen`
   - **Instagram**: `messages, messaging_postbacks`
5. **WhatsApp Embedded Signup** (lets an owner add a WhatsApp number without leaving Raqimo):
   - Facebook Login for Business → Configurations → create one more, type **WhatsApp Embedded Signup**, permissions `whatsapp_business_management, whatsapp_business_messaging, business_management`, token type **System-user access token** (never expires). Copy its id → `META_WA_CONFIG_ID`.
   - App settings → Basic → **App domains** and Facebook Login → **Allowed domains for the JavaScript SDK**: add the web app's domain (e.g. `app.raqmio.com`). The SDK refuses other origins.
   - Become a **Tech Provider** (App Dashboard → WhatsApp → Get started as a Tech Provider) so customers can onboard their own numbers; each customer's WABA then bills Meta through their own payment method.
6. Going live for customers needs **App Review** (Advanced Access) for the permissions above and **Business Verification**. Until then it works for people with a role on the app (testers).

## 2. Backend environment
```
META_APP_ID=…
META_APP_SECRET=…
META_VERIFY_TOKEN=<random string>
META_CONFIG_ID=…
META_WA_CONFIG_ID=…                        # Embedded Signup configuration (public id)
API_PUBLIC_URL=https://api.raqmio.com      # your deployed API, no /api/v1
SOCIAL_TOKEN_KEY=<openssl rand -hex 32>    # encrypts Meta tokens; keep it forever
AI_AGENT_URL=https://<ai-agent deployment>
AI_AGENT_KEY=<openssl rand -hex 32>        # same value in ai-agent/.env
```
Webhooks need a public HTTPS URL, so this works on the deployed backend (or an ngrok tunnel locally).

## 3. AI agent (ai-agent/)
Deploy the folder as its own Vercel project (Python) or with its Dockerfile. Env: `AI_AGENT_KEY`, `GROQ_API_KEY`.

## 4. In Raqimo
Social → **Channels** → **Connect Meta**. Pick your Pages, Instagram accounts and WhatsApp numbers.
Or **Connect a WhatsApp number** (Embedded Signup): pick or create the WhatsApp Business Account and number in Meta's window; Raqimo registers the number and subscribes it.
Raqimo checks every channel daily. A broken one shows **Reconnect** with the reason, owners/admins get a notification, and WhatsApp links made with a personal login warn 7 days before they expire.
Each channel gets an AI mode: **Off**, **Suggest** (AI drafts, a person approves) or **Auto** (AI answers when confident, hands complaints and unknown prices to your team).

## Pricing (shown in Social → Usage & pricing)
- WhatsApp (Meta bills your WhatsApp Business Account in USD): Egypt marketing $0.0644, utility/authentication/service $0.0036 per delivered message; 1,000 free service messages per number per month (rate card effective 2026-10-01).
- Messenger, Instagram messages, posting and Lead Ads: no Meta charge.
- AI replies: Groq llama-3.3-70b — $0.59 / 1M input tokens, $0.79 / 1M output tokens.

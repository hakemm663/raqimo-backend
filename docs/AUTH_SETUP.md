# Auth setup — Raqimo

**How auth is split (read this first):** Supabase Auth performs sign-up, sign-in,
password reset, OTP, and Google OAuth **directly between the client (web/mobile)
and Supabase**. This NestJS backend only **verifies** the resulting JWT
(`supabase-auth.guard.ts`) and serves data under RLS. So most of the items below
are **Supabase dashboard config** or **web/mobile frontend** — not backend code.

Supabase project ref: `ylyxhzzwiyetkujwhflk`
Web app: `https://app.raqmio.com` · Local dev: `http://localhost:5173` (adjust to your Vite port)

---

## 1. Fix "Continue with Google" (`redirect_uri_mismatch`)

The error names the exact missing URL:
`redirect_uri=https://ylyxhzzwiyetkujwhflk.supabase.co/auth/v1/callback`.
Your Google Cloud OAuth client had **Authorized redirect URIs empty** — that's the bug.

**Google Cloud → APIs & Services → Credentials → (your OAuth 2.0 Web client):**
- **Authorized redirect URIs → Add URI** (this is the one that was missing):
  ```
  https://ylyxhzzwiyetkujwhflk.supabase.co/auth/v1/callback
  ```
- **Authorized JavaScript origins → Add** each app origin:
  ```
  https://app.raqmio.com
  https://raqmio.com
  https://www.raqmio.com
  http://localhost:5173
  ```
- Save. Google says changes take **5 minutes to a few hours** to propagate.

**Supabase → Authentication → Providers → Google:** confirm the Client ID + Client
Secret match this exact OAuth client (they do in your screenshot).

**Supabase → Authentication → URL Configuration:**
- **Site URL:** `https://app.raqmio.com`
- **Redirect URLs (allow list):** add `https://app.raqmio.com/**` and, for dev,
  `http://localhost:5173/**`.

> Key point: the **redirect URI** goes to Supabase's `/auth/v1/callback` (not your
> app). Your app URLs go in **JavaScript origins** + Supabase's redirect allow-list.

---

## 2. Password rules + confirm password

- **Password strength** is a **Supabase setting**: Authentication → Providers →
  Email → *Password Requirements* → set minimum length (≥ 8) and require
  lowercase + uppercase + digits + symbols. Supabase then rejects weak passwords
  at sign-up/reset, and the client shows the message.
- **Confirm-password** and the live strength meter are **frontend** (raqimo-web /
  raqimo-mobile): compare the two fields and validate before calling
  `supabase.auth.signUp`/`updateUser`.

---

## 3. Sign-up that captures all user data

Client call (web/mobile):
```ts
await supabase.auth.signUp({
  email, password,
  options: { data: { full_name: ownerName, phone } },   // written to profiles by a DB trigger
});
```
The `handle_new_user` trigger copies `full_name`/`phone` into `public.profiles`.
Then, once signed in, create the business:
```
POST /api/v1/businesses   { "name": "...", "ownerName": "...", "nameAr": "...", ... }
```
A DB trigger auto-enrolls the creator as the business `owner`. The app can then
bootstrap with `GET /api/v1/me` (profile + businesses).

---

## 4. Forgot password — email OTP (no SMS), branded

Configure once, then it's a pure client + Supabase flow (backend not involved).

**Branded sender — Supabase → Project Settings → Authentication → SMTP Settings:**
- Turn on **Custom SMTP** and set the From name/address (e.g. `Raqimo` /
  `raqimosupport@gmail.com`).
- Gmail SMTP works for testing but is rate-limited and not meant for production
  bulk mail — for production use a transactional provider (Resend, SendGrid,
  Postmark, or Amazon SES). If using Gmail: enable 2FA and create an **App
  Password**; host `smtp.gmail.com`, port `465` (SSL) or `587` (TLS).

**Branded template with an OTP code — Supabase → Authentication → Email Templates:**
- Edit **Reset Password** (and **Magic Link**) with Raqimo branding and show the
  code using `{{ .Token }}` (a 6-digit OTP) instead of only `{{ .ConfirmationURL }}`.

**Client flow (web + mobile — no SMS):**
1. User enters email → `supabase.auth.signInWithOtp({ email })` (or
   `resetPasswordForEmail(email)`), which emails the branded OTP.
2. User enters the code → `supabase.auth.verifyOtp({ email, token, type: 'recovery' })`
   → returns a session.
3. With that session (after confirm-password + strength checks in the UI) →
   `supabase.auth.updateUser({ password: newPassword })`.
4. On success → route to the dashboard.

> Do **not** route password reset through this backend. Re-implementing OTP/reset
> server-side would duplicate security-critical logic Supabase already hardens.

---

## 5. What THIS backend PR changed (feat/auth)

- **Fixed "Failed to save profile":** `businesses` DTO now accepts `ownerName` /
  `ownerNameAr` (mapped to `owner_name` / `owner_name_ar`). The profile page's
  Owner Name fields were previously rejected by the strict `ValidationPipe`
  (`forbidNonWhitelisted`), which failed the whole request.
- **Added `GET /api/v1/me`** — profile + the businesses the caller belongs to.
- **Added `PATCH /api/v1/me`** — update `fullName`, `phone`, `locale`.

**Contract note for the web team:** send **camelCase** keys to the API
(`ownerName`, `nameAr`, `taxNumber`, `commercialRegister`, `bankName`, `bankIban`,
`instapayHandle`, `walletNumber`, …). Snake_case keys are rejected. If your
"Failed to save profile" persists after this PR, capture the exact 400 response
body — it names the offending field.

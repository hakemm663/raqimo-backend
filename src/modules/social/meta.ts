import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { loadEnv } from '../../config/env';

/**
 * Meta (Facebook / Instagram / WhatsApp) plumbing: config, token encryption,
 * webhook signatures, OAuth state, Graph calls and the WhatsApp rate card.
 * Tokens never leave the backend: they are AES-256-GCM encrypted at rest and
 * only decrypted in memory for a Graph call.
 */

export const META_SCOPES = [
  'business_management', 'pages_show_list', 'pages_messaging', 'pages_manage_metadata', 'pages_read_engagement',
  'pages_manage_posts', 'instagram_basic', 'instagram_manage_messages', 'instagram_content_publish',
  'leads_retrieval', 'ads_read', 'whatsapp_business_management', 'whatsapp_business_messaging',
] as const;

export function metaConfig() {
  const e = loadEnv() as any;
  const apiBase = String(e.API_PUBLIC_URL ?? '').replace(/\/$/, '');
  return {
    appId: e.META_APP_ID as string | undefined,
    appSecret: e.META_APP_SECRET as string | undefined,
    verifyToken: e.META_VERIFY_TOKEN as string | undefined,
    configId: e.META_CONFIG_ID as string | undefined,
    /** Facebook Login for Business configuration used by WhatsApp Embedded Signup (JS SDK). */
    waConfigId: e.META_WA_CONFIG_ID as string | undefined,
    version: (e.META_GRAPH_VERSION as string) || 'v26.0',
    tokenKey: e.SOCIAL_TOKEN_KEY as string | undefined,
    apiBase,
    prefix: String(e.API_PREFIX ?? 'api/v1'),
    appPublicUrl: String(e.APP_PUBLIC_URL ?? '').replace(/\/$/, ''),
    agentUrl: (e.AI_AGENT_URL as string | undefined)?.replace(/\/$/, ''),
    agentKey: e.AI_AGENT_KEY as string | undefined,
    aiInPerM: Number(e.AI_USD_PER_M_INPUT ?? 0.59),
    aiOutPerM: Number(e.AI_USD_PER_M_OUTPUT ?? 0.79),
  };
}
export type MetaConfig = ReturnType<typeof metaConfig>;
export const metaReady = (c: MetaConfig) => !!(c.appId && c.appSecret && c.verifyToken && c.tokenKey && c.apiBase);
export const webhookUrl = (c: MetaConfig) => `${c.apiBase}/${c.prefix}/webhooks/meta`;
export const callbackUrl = (c: MetaConfig) => `${c.apiBase}/${c.prefix}/social/meta/callback`;

// ── Token encryption (AES-256-GCM) ──────────────────────────────────────────
function key(raw: string | undefined): Buffer {
  if (!raw) throw new Error('SOCIAL_TOKEN_KEY is not set');
  const k = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (k.length !== 32) throw new Error('SOCIAL_TOKEN_KEY must be 32 bytes (64 hex chars or base64)');
  return k;
}
export function encryptToken(plain: string, rawKey = metaConfig().tokenKey): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(rawKey), iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join(':');
}
export function decryptToken(blob: string, rawKey = metaConfig().tokenKey): string {
  const [v, iv, tag, data] = blob.split(':');
  if (v !== 'v1' || !iv || !tag || !data) throw new Error('Unknown token format');
  const d = createDecipheriv('aes-256-gcm', key(rawKey), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}

// ── Webhook signature (X-Hub-Signature-256) ─────────────────────────────────
export function validSignature(raw: Buffer | undefined, header: string | undefined, secret: string | undefined): boolean {
  if (!raw || !header || !secret || !header.startsWith('sha256=')) return false;
  const expected = Buffer.from('sha256=' + createHmac('sha256', secret).update(raw).digest('hex'));
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ── OAuth state: who started the connection, signed, 15 minutes ─────────────
export function signState(p: { b: string; u: string }, secret: string, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ ...p, exp: now + 15 * 60_000, n: randomBytes(8).toString('hex') })).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}
export function readState(state: string, secret: string, now = Date.now()): { b: string; u: string } | null {
  const [body, sig] = String(state ?? '').split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', secret).update(body).digest('base64url');
  if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (typeof p.b !== 'string' || typeof p.u !== 'string' || Number(p.exp) < now) return null;
    return { b: p.b, u: p.u };
  } catch { return null; }
}

// ── Graph API ───────────────────────────────────────────────────────────────
export class GraphError extends Error {
  constructor(message: string, readonly code?: number, readonly status?: number, readonly subcode?: number) { super(message); }
  /** Stable slug for clients and channel health (see graphReason). */
  get reason(): string { return graphReason(this.code); }
  /** True when only a new Meta login fixes it (expired token, missing permission). */
  get needsReconnect(): boolean { return needsReconnect(this.code); }
}

/** Meta error code → stable reason slug (documented in API_CONTRACT.md). */
/** Our code for Meta's "#10: only app admins/developers/testers until App Review" —
 *  a per-recipient app-access limit, not a broken channel (no reconnect fixes it). */
export const APP_REVIEW_CODE = -10;
/** Our code for a HUMAN_AGENT-tagged reply (24h–7d) that Meta refused because the app
 *  has no approved "Human Agent" permission. Per-message, not a broken channel. */
export const HUMAN_AGENT_CODE = -11;
const APP_REVIEW_RE = /not admins, developers or testers|until .*permission is reviewed/i;

export function graphReason(code: number | undefined): string {
  if (code === APP_REVIEW_CODE) return 'app_review_required';
  if (code === HUMAN_AGENT_CODE) return 'human_agent_not_approved';
  if (code === 131037) return 'display_name_pending';
  if (code === 190 || code === 102) return 'token_expired';
  if (code === 10 || (code !== undefined && code >= 200 && code <= 299)) return 'permission_missing';
  if (code === 4 || code === 17 || code === 32 || code === 613 || code === 80007 || code === 130429 || code === 131056) return 'rate_limited';
  if (code === 368) return 'blocked_by_meta';
  if (code === 131031) return 'account_locked';
  if (code === 133010) return 'number_not_registered';
  if (code === 131047) return 'window_closed';
  if (code === 131026 || code === 551) return 'recipient_unavailable';
  if (code === 131030) return 'not_a_test_recipient';
  if (code === 100) return 'invalid_request';
  return 'meta_error';
}
export function needsReconnect(code: number | undefined): boolean {
  const r = graphReason(code);
  return r === 'token_expired' || r === 'permission_missing' || r === 'account_locked' || r === 'number_not_registered';
}
const log = new Logger('MetaGraph');

export async function graph<T = any>(
  path: string, opts: { token?: string; method?: 'GET' | 'POST' | 'DELETE'; query?: Record<string, string | number | undefined>; body?: unknown; host?: string } = {},
): Promise<T> {
  const c = metaConfig();
  const url = new URL(`${opts.host ?? 'https://graph.facebook.com'}/${c.version}/${path.replace(/^\//, '')}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    method: opts.method ?? 'GET',
    headers: { ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}), ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json?.error) {
    const e = json?.error ?? {};
    // Log Meta's code only (never tokens); return a safe message to callers.
    log.warn(`Graph ${opts.method ?? 'GET'} ${url.pathname} → ${res.status} code=${e.code ?? '-'} sub=${e.error_subcode ?? '-'}`);
    const code = APP_REVIEW_RE.test(String(e.message ?? '')) ? APP_REVIEW_CODE : e.code;
    throw new GraphError(friendlyGraphError(code, e.error_user_msg ?? e.message, e.error_subcode), code, res.status, e.error_subcode);
  }
  return json as T;
}

export function friendlyGraphError(code: number | undefined, fallback?: string, subcode?: number): string {
  // Messenger/Instagram report a closed 24h window as #10 with this subcode.
  if (subcode === 2018278 || subcode === 2534022) return 'More than 24 hours passed since the customer\'s last message, so Meta blocks replies here.';
  switch (code) {
    case APP_REVIEW_CODE: return 'Meta only lets this app message its admins, developers and testers until App Review approves messaging. Add this person as a tester in the Meta app, or finish App Review.';
    case HUMAN_AGENT_CODE: return 'More than 24 hours passed since the customer\'s last message. Replying later needs Meta\'s "Human Agent" permission, which this app does not have yet. Reply within 24 hours of their next message.';
    // Meta: a "555 business phone number" (the free +1 555 number from Embedded Signup) can send only 5 messages in a
    // rolling 24 hours until its display name is approved; 131037 is that cap (developers.facebook.com, WhatsApp error codes).
    case 131037: return 'This is Meta\'s free +1 555 WhatsApp number: it can send only 5 messages in any 24 hours until Meta approves its display name, and today\'s 5 are used. Sending resumes as earlier messages pass 24 hours. Connect your own business number in Channels to remove the limit.';
    case 190: return 'The Meta connection expired. Reconnect your Meta account in Social → Channels.';
    case 10: case 200: {
      // Keep Meta's own reason: "permission" covers app-review access, Page roles and policy blocks alike.
      const why = fallback && fallback.length < 180 ? ` (${fallback})` : '';
      return `Meta refused this: permission missing${why}. Reconnect and approve all permissions.`;
    }
    case 131047: return 'More than 24 hours passed since the customer\'s last message. Send an approved template instead.';
    case 131026: return 'This number cannot receive WhatsApp messages.';
    case 131030: return 'This number is not in your test recipients list yet (WhatsApp test mode).';
    case 551: return 'This person isn\'t available to message right now.';
    case 4: case 17: case 32: case 80007: case 613: case 130429: case 131056: return 'Meta rate limit reached. Try again in a few minutes.';
    case 102: return 'The Meta connection expired. Reconnect your Meta account in Social → Channels.';
    case 368: return 'Meta temporarily blocked this account for a policy reason. Check Meta Business Suite.';
    case 131031: return 'Meta locked this WhatsApp account. Check WhatsApp Manager in Meta Business Suite.';
    case 133010: return 'This WhatsApp number is not registered yet. Finish the WhatsApp setup in Social → Channels.';
    default: return fallback && fallback.length < 200 ? `Meta: ${fallback}` : 'Meta could not complete this request. Try again.';
  }
}

// ── WhatsApp rate card (USD per delivered message) ──────────────────────────
/** Meta's published list rates. Source: developers.facebook.com/documentation/business-messaging/whatsapp/pricing
 *  (USD rate card effective 2026-10-01; Egypt unchanged since the 2026-01-01 marketing decrease). */
export const WHATSAPP_RATE_CARD = {
  effective: '2026-10-01',
  currency: 'USD',
  source: 'https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing',
  freeServicePerNumberPerMonth: 1000,
  markets: {
    EG: { label: 'Egypt (+20)', prefix: '20', marketing: 0.0644, utility: 0.0036, authentication: 0.0036, authentication_international: 0.065, service: 0.0036 },
  } as Record<string, { label: string; prefix: string; marketing: number; utility: number; authentication: number; authentication_international: number; service: number }>,
  notes: [
    'Meta charges per delivered message and bills your WhatsApp Business Account directly.',
    'Each WhatsApp number gets 1,000 free service messages a month; Meta marks them as not billable.',
    'Messages sent in a free entry point window (customer came from a Click-to-WhatsApp ad) are free.',
    'Messenger and Instagram messages have no per-message charge.',
  ],
};
export function marketFor(waId: string | undefined) {
  if (!waId) return null;
  return Object.entries(WHATSAPP_RATE_CARD.markets).find(([, m]) => waId.startsWith(m.prefix)) ?? null;
}
/** Cost of one delivered WhatsApp message, or null when the market is not on Raqimo's card. */
export function whatsappCost(waId: string | undefined, category: string | undefined, billable: boolean): number | null {
  if (!billable) return 0;
  const m = marketFor(waId)?.[1];
  if (!m || !category) return null;
  const rate = (m as any)[category];
  return typeof rate === 'number' ? rate : null;
}
export function aiCost(inputTokens: number, outputTokens: number, c = metaConfig()): number {
  return Number(((inputTokens * c.aiInPerM + outputTokens * c.aiOutPerM) / 1_000_000).toFixed(6));
}

/** Page webhook fields Raqimo needs (Messenger + Instagram DMs arrive through the Page). */
export const PAGE_FIELDS = ['messages', 'messaging_postbacks', 'message_deliveries', 'message_reads', 'message_reactions', 'messaging_referrals', 'leadgen'];

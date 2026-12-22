import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AutomationService } from '../lifecycle/automation.service';
import { isMissingRelation, ModelQualification, QualificationWrite, SalesContext } from '../businesses/sales-context';
import { guardLinkPromise } from '../ai/agent-actions.business';
import { catalogFrom, plannedActions, readSalesResult, recordQualification, ReplyTurn, salesBlock } from './sales-mode';
import { WebhookActions } from './webhook-actions';
import { SmartAssignService } from '../work/smart-assign.service';
import { AuditService } from '../../common/audit/audit.service';
import { randomBytes } from 'node:crypto';
import { SupabaseService } from '../../supabase/supabase.service';
import { NotificationsService } from '../notifications/notifications.service';
import { dbError, ilikeAny, searchTerm } from '../../common/db/db-error';
import { aiCost, decryptToken, friendlyGraphError, graph, GraphError, HUMAN_AGENT_CODE, metaConfig, PAGE_FIELDS, whatsappCost } from './meta';
import { replyLanguage } from '../../common/language';
import { runInBackground } from '../../common/background';
import { InboundEvent, leadFields, LeadEvent, parseWebhook, phoneKey, Platform, PostActivityEvent, ReactionEvent, ReferralEvent, StatusEvent } from './webhook-parse';
import { ListConversationsDto, SendTemplateDto, UpdateConversationDto } from './social.dto';

const WINDOW_MS = 24 * 3600_000;
const HUMAN_AGENT_MS = 7 * 24 * 3600_000;
/** Total time one AI reply may take (both attempts). Runs after Meta already got its 200. */
const AGENT_BUDGET_MS = 25_000;
/** Below this, a second attempt cannot finish: give up and leave a draft instead. */
const AGENT_MIN_ATTEMPT_MS = 6_000;
/** A reply that says a payment/pay link is coming (EN / AR / Franco). */
const PROMISES_LINK = /\b(pay(ment)?\s*link|link)\b|لينك|رابط|link el daf3/i;
type AgentFailure = 'ai_busy' | 'timeout' | 'agent_unavailable';
type AgentCall = { ok: true; data: any } | { ok: false; reason: AgentFailure };
type AgentRun = { kind: 'skipped' } | { kind: 'failed'; reason: AgentFailure } | { kind: 'ok'; a: any };
/** Shown as a draft when the AI could not answer, so a person can send it with one tap. */
const HOLDING_REPLY = {
  ar: 'أهلاً بيك! استلمنا رسالتك وحد من فريقنا هيرد عليك في أقرب وقت.',
  en: 'Thanks for your message! A member of our team will reply shortly.',
} as const;
const FAILURE_NOTE: Record<AgentFailure, string> = {
  ai_busy: 'AI was busy (provider limit) — holding reply, review before sending · المساعد كان مشغولًا — رد مؤقت، راجعه قبل الإرسال',
  timeout: 'AI took too long — holding reply, review before sending · المساعد تأخر — رد مؤقت، راجعه قبل الإرسال',
  agent_unavailable: 'AI is unavailable — holding reply, review before sending · المساعد غير متاح — رد مؤقت، راجعه قبل الإرسال',
};
const CONV_SELECT = '*, channel:social_channels(id, platform, name, handle, picture_url, ai_mode), customer:customers(id, name, phone, email, lifecycle_stage, lead_status)';
const ATTACH_BUCKET = 'social-media';
const ATTACH_EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'application/pdf': 'pdf',
  'video/mp4': 'mp4', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg',
};
const ATTACH_KIND: Record<string, 'image' | 'document' | 'video' | 'audio'> = {
  jpg: 'image', png: 'image', webp: 'image', gif: 'image', pdf: 'document', mp4: 'video', mp3: 'audio', ogg: 'audio',
};
/** Messenger / Instagram Send API reaction names. */
const REACTION_NAME: Record<string, string> = { '❤️': 'love', '😆': 'smile', '😮': 'wow', '😢': 'sad', '😠': 'angry', '👍': 'like', '👎': 'dislike' };
const SOURCE: Record<Platform, string> = { whatsapp: 'whatsapp', messenger: 'facebook', instagram: 'instagram' };
const ACTIVITY_KIND: Record<Platform, string> = { whatsapp: 'whatsapp', messenger: 'messenger', instagram: 'instagram' };

type Channel = { id: string; business_id: string; platform: Platform; external_id: string; page_id: string | null; waba_id: string | null; name: string; ai_mode: 'off' | 'suggest' | 'auto'; ai_instructions: string | null };

/**
 * Social inbox. Inbound traffic arrives through the HMAC-verified Meta webhook
 * (service role, no user). People read and reply through RLS (forUser). A
 * channel's token is decrypted only after the caller's RLS read of the
 * conversation succeeded.
 */
type WebhookLog = { business_id: string; entity_type: 'webhook'; entity_id: string; kind: string; actor_user_id: null; data: Record<string, unknown> };

/** WhatsApp send target: a business-scoped user id (e.g. "US.1349…") goes in `recipient`, a phone number in `to`
 *  (developers.facebook.com/docs/whatsapp/business-scoped-user-ids — "set the recipient field to their BSUID"). */
export function waTarget(id: string): { to: string } | { recipient: string } {
  return /^[A-Z]{2}\.[A-Za-z0-9.]+$/.test(id) ? { recipient: id } : { to: id };
}

@Injectable()
export class SocialService {
  private readonly log = new Logger('Social');
  constructor(
    private readonly supabase: SupabaseService, private readonly notifications: NotificationsService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  private admin() { return this.supabase.admin(); }

  // ── Webhook ingest ────────────────────────────────────────────────────────
  async ingest(payload: unknown) {
    const p = parseWebhook(payload);
    const logs: WebhookLog[] = [];
    for (const e of p.inbound) await this.safe(() => this.onInbound(e, logs), 'inbound');
    for (const r of p.referrals) await this.safe(() => this.onReferral(r), 'referral');
    for (const s of p.statuses) await this.safe(() => this.onStatus(s, logs), 'status');
    for (const l of p.leads) await this.safe(() => this.onLeadAd(l, logs), 'leadgen');
    for (const r of p.reactions) await this.safe(() => this.onReaction(r), 'reaction');
    for (const a of p.posts) await this.safe(() => this.onPostActivity(a, logs), 'post');
    // Delivery log for Settings → Webhooks: one insert per POST, after the real work, never blocking it.
    if (logs.length) await this.safe(async () => {
      const { error } = await this.admin().from('business_events').insert(logs);
      if (error) throw new Error(error.code ?? error.message);
    }, 'log');
    return { inbound: p.inbound.length, statuses: p.statuses.length, leads: p.leads.length };
  }
  private async safe(fn: () => Promise<unknown>, what: string) {
    try { await fn(); } catch (e) { this.log.error(`webhook ${what} failed: ${e instanceof Error ? e.message : e}`); }
  }
  private logRow(ch: Channel, kind: string, data: Record<string, unknown> = {}): WebhookLog {
    return { business_id: ch.business_id, entity_type: 'webhook', entity_id: ch.id, kind: `meta.${kind}`, actor_user_id: null, data: { platform: ch.platform, channel: ch.name, ...data } };
  }

  private async channelBy(platform: Platform, externalId: string): Promise<Channel | null> {
    const { data } = await this.admin().from('social_channels').select('*').eq('platform', platform).eq('external_id', externalId).eq('status', 'active').maybeSingle();
    return (data as Channel) ?? null;
  }
  private async tokenFor(channelId: string): Promise<string> {
    const { data } = await this.admin().from('social_channel_secrets').select('access_token_enc').eq('channel_id', channelId).maybeSingle();
    if (!data?.access_token_enc) throw new BadRequestException('This channel is not connected. Reconnect Meta in Social → Channels.');
    return decryptToken(data.access_token_enc);
  }

  // ── Webhook health ────────────────────────────────────────────────────────
  /**
   * Ask Meta which webhook fields each connected Page is subscribed to for this
   * app (`fix` re-subscribes the missing ones), plus when Raqimo last received
   * an event. Meta only delivers if BOTH the Page subscription here AND the app's
   * Webhooks product (callback URL + fields, set in the Meta dashboard) are on.
   */
  async webhookHealth(token: string, b: string, fix = false) {
    const { data: rows, error } = await this.supabase.forUser(token).from('social_channels')
      .select('id, platform, name, page_id, external_id, status').eq('business_id', b);
    if (error) throw dbError(error);
    const appId = metaConfig().appId;
    const pages = new Map<string, { channelIds: string[]; names: string[] }>();
    for (const r of (rows ?? []) as any[]) {
      if (r.platform === 'whatsapp') continue;
      const pid = r.page_id ?? r.external_id;
      const e = pages.get(pid) ?? { channelIds: [], names: [] };
      e.channelIds.push(r.id); e.names.push(r.name); pages.set(pid, e);
    }
    const out: { pageId: string; channels: string[]; subscribed: boolean; fields: string[]; missing: string[]; fixed?: boolean; error?: string }[] = [];
    for (const [pageId, p] of pages) {
      try {
        const pageToken = await this.tokenFor(p.channelIds[0]);
        const read = async () => {
          const r = await graph<any>(`${pageId}/subscribed_apps`, { token: pageToken });
          const mine = (r.data ?? []).find((a: any) => String(a.id) === String(appId));
          return (mine?.subscribed_fields ?? []) as string[];
        };
        let fields = await read();
        let missing = PAGE_FIELDS.filter((f) => !fields.includes(f));
        let fixed: boolean | undefined;
        if (fix && missing.length) {
          // `feed` (post comments/reactions) needs extra Page permissions: try it, never let it block messaging.
          await graph(`${pageId}/subscribed_apps`, { token: pageToken, method: 'POST', query: { subscribed_fields: [...PAGE_FIELDS, 'feed'].join(',') } })
            .catch(() => graph(`${pageId}/subscribed_apps`, { token: pageToken, method: 'POST', query: { subscribed_fields: PAGE_FIELDS.join(',') } }));
          await this.admin().from('social_channels').update({ webhook_subscribed: true }).in('id', p.channelIds);
          fields = await read(); missing = PAGE_FIELDS.filter((f) => !fields.includes(f)); fixed = true;
        }
        out.push({ pageId, channels: p.names, subscribed: fields.length > 0, fields, missing, fixed });
      } catch (e) {
        out.push({ pageId, channels: p.names, subscribed: false, fields: [], missing: PAGE_FIELDS, error: e instanceof GraphError ? e.message : e instanceof Error ? e.message : 'check_failed' });
      }
    }
    const { data: last } = await this.supabase.forUser(token).from('business_events').select('created_at')
      .eq('business_id', b).eq('entity_type', 'webhook').like('kind', 'meta.%').order('created_at', { ascending: false }).limit(1).maybeSingle();
    return { pages: out, required: PAGE_FIELDS, lastEventAt: (last as any)?.created_at ?? null };
  }

  // ── History import ────────────────────────────────────────────────────────
  /**
   * Import recent Messenger / Instagram threads through the Conversations API.
   * Webhooks deliver only messages that arrive after connecting (and, while the
   * Meta app is in development mode, only from people with an app role), so a
   * freshly connected Page would otherwise show an empty inbox. Idempotent:
   * messages are keyed by Meta's message id. No notifications, no AI replies.
   */
  async syncChannel(token: string, b: string, id: string) {
    const { data: own } = await this.supabase.forUser(token).from('social_channels').select('id').eq('id', id).eq('business_id', b).maybeSingle();
    if (!own) throw new NotFoundException('Channel not found');
    const db = this.admin();
    const ch = (await db.from('social_channels').select('*').eq('id', id).single()).data as Channel;
    if (ch.platform === 'whatsapp') return { conversations: 0, messages: 0 }; // WhatsApp has no history API
    const pageToken = await this.tokenFor(ch.id);
    const res = await graph<any>(`${ch.page_id ?? ch.external_id}/conversations`, {
      token: pageToken,
      query: { platform: ch.platform, limit: 25, fields: 'id,updated_time,participants,messages.limit(25){id,message,from,created_time,attachments}' },
    }).catch((e) => { throw new BadRequestException(e instanceof GraphError ? e.message : 'Could not load chats from Meta.'); });

    let conversations = 0, messages = 0;
    for (const t of res.data ?? []) {
      try {
        const n = await this.importThread(ch, t);
        if (n >= 0) { conversations++; messages += n; }
      } catch (e) { this.log.error(`sync thread failed: ${e instanceof Error ? e.message : e}`); }
    }
    return { conversations, messages };
  }

  /** Store one Graph conversation; returns the number of new messages, or -1 if skipped. */
  private async importThread(ch: Channel, t: any): Promise<number> {
    const db = this.admin();
    const other = (t.participants?.data ?? []).find((p: any) => p.id && p.id !== ch.external_id && p.id !== ch.page_id);
    if (!other) return -1;
    const userId = String(other.id);
    const name: string | null = other.name || (other.username ? `@${other.username}` : null);
    const msgs = [...(t.messages?.data ?? [])]
      .filter((m: any) => m.id && m.created_time)
      .sort((a: any, z: any) => String(a.created_time).localeCompare(String(z.created_time)));
    if (!msgs.length) return -1;
    const fromCustomer = (m: any) => String(m.from?.id ?? '') === userId;

    let { data: conv } = await db.from('social_conversations').select('*').eq('channel_id', ch.id).eq('external_user_id', userId).maybeSingle();
    if (!conv) {
      const customerId = await this.findOrCreateLead(ch, userId, name);
      const ins = await db.from('social_conversations').insert({
        business_id: ch.business_id, channel_id: ch.id, platform: ch.platform, external_user_id: userId, display_name: name, customer_id: customerId,
      }).select('*').single();
      if (ins.error) {
        if (ins.error.code !== '23505') throw ins.error;
        conv = (await db.from('social_conversations').select('*').eq('channel_id', ch.id).eq('external_user_id', userId).single()).data;
      } else conv = ins.data;
    }

    const ids = msgs.map((m: any) => String(m.id));
    const { data: have } = await db.from('social_messages').select('external_id').eq('business_id', ch.business_id).in('external_id', ids);
    const known = new Set((have ?? []).map((r: any) => r.external_id));
    const rows = msgs.filter((m: any) => !known.has(String(m.id))).map((m: any) => ({
      business_id: ch.business_id, conversation_id: conv.id,
      direction: fromCustomer(m) ? 'in' : 'out', author: fromCustomer(m) ? 'customer' : 'agent',
      kind: m.message ? 'text' : m.attachments?.data?.length ? 'image' : 'other', body: m.message || null,
      external_id: String(m.id), status: fromCustomer(m) ? 'received' : 'sent', created_at: new Date(m.created_time).toISOString(),
    }));
    if (rows.length) {
      const { error } = await db.from('social_messages').insert(rows);
      if (error && error.code !== '23505') throw error;
    }

    const last = msgs[msgs.length - 1];
    const lastIn = [...msgs].reverse().find(fromCustomer);
    let waiting = 0; // customer messages after our last reply
    for (let i = msgs.length - 1; i >= 0 && fromCustomer(msgs[i]); i--) waiting++;
    const lastAt = new Date(last.created_time).toISOString();
    if (!conv.last_message_at || Date.parse(conv.last_message_at) < Date.parse(lastAt)) {
      await db.from('social_conversations').update({
        last_message_at: lastAt, last_message_preview: (last.message || '[attachment]').slice(0, 140),
        ...(lastIn ? { last_inbound_at: new Date(lastIn.created_time).toISOString() } : {}),
        unread_count: Math.max(conv.unread_count ?? 0, waiting),
        ...(conv.display_name ? {} : { display_name: name }),
      }).eq('id', conv.id);
    }
    return rows.length;
  }

  private async onInbound(e: InboundEvent, logs?: WebhookLog[]) {
    const ch = await this.channelBy(e.platform, e.channelExternalId);
    if (!ch) return;
    logs?.push(this.logRow(ch, 'message', { kind: e.kind }));
    const db = this.admin();
    let { data: conv } = await db.from('social_conversations').select('*').eq('channel_id', ch.id).eq('external_user_id', e.userId).maybeSingle();
    const isNew = !conv;
    if (!conv) {
      const name = e.name || (await this.profileName(ch, e.userId)) || null;
      const customerId = await this.findOrCreateLead(ch, e.userId, name);
      const ins = await db.from('social_conversations').insert({
        business_id: ch.business_id, channel_id: ch.id, platform: ch.platform, external_user_id: e.userId,
        display_name: name, customer_id: customerId,
      }).select('*').single();
      if (ins.error) {
        if (ins.error.code !== '23505') throw ins.error;
        conv = (await db.from('social_conversations').select('*').eq('channel_id', ch.id).eq('external_user_id', e.userId).single()).data;
      } else conv = ins.data;
    }
    const msg = await db.from('social_messages').insert({
      business_id: ch.business_id, conversation_id: conv.id, direction: 'in', author: 'customer',
      kind: e.kind, body: e.body, media_url: e.mediaUrl ?? null, external_id: e.externalId, status: 'received', created_at: e.at,
    }).select('id').single();
    if (msg.error) { if (msg.error.code === '23505') return; throw msg.error; } // Meta retried — already stored

    const preview = e.body ?? `[${e.kind}]`;
    await db.from('social_conversations').update({
      last_message_at: e.at, last_inbound_at: e.at, last_message_preview: preview.slice(0, 140),
      unread_count: (conv.unread_count ?? 0) + 1, status: 'open',
    }).eq('id', conv.id);

    if (isNew || (conv.unread_count ?? 0) === 0) {
      const who = conv.display_name || e.name || 'A customer';
      const net = { whatsapp: 'WhatsApp', messenger: 'Messenger', instagram: 'Instagram' }[ch.platform];
      await this.notify(ch.business_id, conv.assigned_user_id, {
        titleEn: isNew ? `New ${net} lead` : `New ${net} message`, titleAr: isNew ? `عميل جديد من ${net}` : `رسالة جديدة على ${net}`,
        bodyEn: `${who}: ${preview.slice(0, 90)}`, bodyAr: `${who}: ${preview.slice(0, 90)}`,
      }, { type: 'social_message', route: 'social', conversationId: conv.id });
    }
    if (e.kind === 'text' && e.body && ch.ai_mode !== 'off' && !conv.ai_paused) {
      // Meta wants 200 within 5 s (developers.facebook.com/docs/messenger-platform/webhooks); the AI takes
      // longer, so it runs after the response (waitUntil on Vercel).
      this.deferAgent(ch, conv.id, ch.ai_mode === 'auto' ? 'auto' : 'suggest');
    }
  }

  private async profileName(ch: Channel, userId: string): Promise<string | null> {
    if (ch.platform === 'whatsapp') return null;
    try {
      const token = await this.tokenFor(ch.id);
      const p = await graph<any>(userId, { token, query: { fields: ch.platform === 'instagram' ? 'name,username' : 'name' } });
      return p?.name || (p?.username ? `@${p.username}` : null);
    } catch { return null; }
  }

  /** Every new chat is a lead in CRM unless we already know the person. */
  private async findOrCreateLead(ch: Channel, userId: string, name: string | null): Promise<string | null> {
    const db = this.admin();
    if (ch.platform === 'whatsapp') {
      const hit = await this.findContact(ch.business_id, phoneKey(userId), null);
      if (hit) return hit;
    }
    const display = name || (ch.platform === 'whatsapp' ? `+${userId}` : `${ch.platform === 'instagram' ? 'Instagram' : 'Messenger'} contact`);
    for (let i = 0; i < 3; i++) {
      const { data, error } = await db.from('customers').insert({
        business_id: ch.business_id, code: `C-${randomBytes(3).toString('hex').toUpperCase()}`, name: display,
        phone: ch.platform === 'whatsapp' ? `+${userId}` : null, lifecycle_stage: 'lead', lead_status: 'new',
        source: SOURCE[ch.platform], notes: `Started a ${ch.platform} chat with ${ch.name}.`,
      }).select('id').single();
      if (!error) return data.id;
      if (error.code !== '23505') { this.log.warn(`lead create failed: ${error.code}`); return null; }
    }
    return null;
  }

  private async onStatus(s: StatusEvent, logs?: WebhookLog[]) {
    const ch = await this.channelBy(s.platform, s.channelExternalId);
    if (!ch) return;
    if (s.status === 'failed') logs?.push(this.logRow(ch, 'status_failed', { error: s.error ?? null }));
    const db = this.admin();
    const patch: Record<string, unknown> = { status: s.status };
    if (s.error) patch.error = s.error;
    if (s.pricing) { patch.pricing_category = s.pricing.category ?? null; patch.billable = s.pricing.billable; }
    // Never move a message backwards (read → delivered).
    const order = ['queued', 'sent', 'delivered', 'read'];
    const { data: m } = await db.from('social_messages').select('id, status').eq('business_id', ch.business_id).eq('external_id', s.externalId).maybeSingle();
    if (m && (s.status === 'failed' || order.indexOf(s.status) > order.indexOf(m.status))) {
      await db.from('social_messages').update(patch).eq('id', m.id);
    }
    if (s.platform === 'whatsapp' && s.pricing && (s.status === 'sent' || s.status === 'delivered')) {
      const cost = whatsappCost(s.recipient, s.pricing.category, s.pricing.billable);
      await db.from('usage_events').upsert({
        business_id: ch.business_id, source: 'whatsapp', kind: 'message', category: s.pricing.category ?? 'unknown',
        billable: s.pricing.billable, units: 1, cost_usd: cost ?? 0, ref_id: s.externalId,
      }, { onConflict: 'business_id,source,kind,ref_id', ignoreDuplicates: true });
    }
  }

  /** Same person = same normalised phone (generated customers.phone_key) or same email. */
  /** The customer reacted to a message (theirs or ours) — shown on the bubble, no notification. */
  private async onReaction(r: ReactionEvent) {
    const ch = await this.channelBy(r.platform, r.channelExternalId);
    if (!ch) return;
    await this.admin().from('social_messages').update({ customer_reaction: r.emoji })
      .eq('business_id', ch.business_id).eq('external_id', r.externalId);
  }

  /** A comment or reaction on one of the business's posts → tell the owner. */
  private async onPostActivity(a: PostActivityEvent, logs?: WebhookLog[]) {
    const ch = await this.channelBy(a.platform, a.channelExternalId);
    if (!ch) return;
    logs?.push(this.logRow(ch, `post_${a.item}`));
    const who = a.name || (a.platform === 'instagram' ? 'Someone on Instagram' : 'Someone on Facebook');
    const whoAr = a.name || 'شخص ما';
    const n = a.item === 'comment'
      ? { titleEn: `New comment on ${ch.name}`, titleAr: `تعليق جديد على ${ch.name}`, bodyEn: `${who}: ${a.text ?? ''}`.slice(0, 140), bodyAr: `${whoAr}: ${a.text ?? ''}`.slice(0, 140) }
      : { titleEn: `New reaction on ${ch.name}`, titleAr: `تفاعل جديد على ${ch.name}`, bodyEn: `${who} reacted${a.text ? ` (${a.text})` : ''} to your post.`, bodyAr: `${whoAr} تفاعل مع منشورك.` };
    await this.notify(ch.business_id, null, n, { type: a.item === 'comment' ? 'social_comment' : 'social_reaction', route: 'social-publishing', ...(a.postId ? { postId: a.postId } : {}) });
  }

  private async findContact(businessId: string, key: string | null, email: string | null | undefined): Promise<string | null> {
    const db = this.admin();
    if (key) {
      const { data } = await db.from('customers').select('id').eq('business_id', businessId).eq('phone_key', key).order('created_at').limit(1);
      if (data?.[0]) return data[0].id;
    }
    if (email) {
      const { data } = await db.from('customers').select('id').eq('business_id', businessId)
        .ilike('email', email.trim().replace(/[\\%_]/g, '\\$&')).order('created_at').limit(1);
      if (data?.[0]) return data[0].id;
    }
    return null;
  }

  /**
   * Facebook / Instagram Lead Ads → a CRM lead within seconds.
   * The touch row is claimed first (unique per leadgen id), so Meta's retries never create a second lead;
   * linking it to the contact records the first-touch campaign, routes the lead and books a call in 15 min (SQL).
   */
  private async onLeadAd(l: LeadEvent, logs?: WebhookLog[]) {
    const ch = await this.channelBy('messenger', l.pageId);
    if (!ch) return;
    logs?.push(this.logRow(ch, 'leadgen'));
    const db = this.admin();
    const claim = await db.from('lead_touches').upsert({
      business_id: ch.business_id, channel_id: ch.id, kind: 'lead_form', platform: 'facebook', external_id: l.leadgenId,
      form_id: l.formId ?? null, ad_id: l.adId ?? null,
    }, { onConflict: 'business_id,kind,external_id', ignoreDuplicates: true }).select('id');
    if (claim.error) throw claim.error;
    const touchId = claim.data?.[0]?.id as string | undefined;
    if (!touchId) return; // already handled
    try {
      const token = await this.tokenFor(ch.id);
      const lead = await graph<any>(l.leadgenId, { token, query: {
        fields: 'created_time,field_data,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,form_id,platform' } });
      const f = leadFields(lead.field_data);
      const ig = lead.platform === 'ig';
      const source = ig ? 'instagram_ads' : 'facebook_ads';
      const touch = {
        platform: ig ? 'instagram' : 'facebook', campaign_id: lead.campaign_id ?? null, campaign_name: lead.campaign_name ?? null,
        adset_id: lead.adset_id ?? null, adset_name: lead.adset_name ?? null, ad_id: lead.ad_id ?? l.adId ?? null, ad_name: lead.ad_name ?? null,
        form_id: lead.form_id ?? l.formId ?? null, occurred_at: lead.created_time ? new Date(lead.created_time).toISOString() : new Date().toISOString(),
      };
      const note = [`Lead form${lead.campaign_name ? ` · campaign “${lead.campaign_name}”` : ''}${lead.ad_name ? ` · ad “${lead.ad_name}”` : ''}`, f.extra].filter(Boolean).join('\n');
      let customerId = await this.findContact(ch.business_id, phoneKey(f.phone), f.email);
      if (!customerId) {
        const { data, error } = await db.from('customers').insert({
          business_id: ch.business_id, code: `C-${randomBytes(3).toString('hex').toUpperCase()}`, name: f.name || 'Ad lead',
          phone: f.phone ?? null, email: f.email ?? null, lifecycle_stage: 'lead', lead_status: 'new', source, notes: note,
        }).select('id').single();
        if (error) throw error;
        customerId = data.id as string;
      }
      await db.from('activities').insert({ business_id: ch.business_id, customer_id: customerId, kind: 'note', title: `Filled a ${ig ? 'Instagram' : 'Facebook'} lead form`, body: note, done_at: null });
      const linked = await db.from('lead_touches').update({ ...touch, customer_id: customerId }).eq('id', touchId);
      if (linked.error) throw linked.error;
      await this.notify(ch.business_id, null, {
        titleEn: 'New lead from your ad', titleAr: 'عميل جديد من إعلانك',
        bodyEn: `${f.name || 'Someone'} filled your lead form. Call them while they're interested.`, bodyAr: `${f.name || 'شخص'} ملأ نموذج إعلانك. اتصل به الآن.`,
      }, { type: 'lead_ad', customerId });
    } catch (e) {
      // Release the claim so Meta's retry can try again.
      await db.from('lead_touches').delete().eq('id', touchId).is('customer_id', null);
      throw e;
    }
  }

  /** Click-to-WhatsApp / click-to-Messenger ad: record the touch on the chat's contact (first touch wins, in SQL). */
  private async onReferral(r: ReferralEvent) {
    const ch = await this.channelBy(r.platform, r.channelExternalId);
    if (!ch) return;
    const db = this.admin();
    const { data: conv } = await db.from('social_conversations').select('customer_id').eq('channel_id', ch.id).eq('external_user_id', r.userId).maybeSingle();
    if (!conv?.customer_id) return;
    const kind = r.platform === 'whatsapp' ? 'ctwa' : 'messenger_ad';
    const { data: seen } = await db.from('lead_touches').select('id').eq('business_id', ch.business_id).eq('kind', kind).eq('external_id', r.externalId).maybeSingle();
    if (seen) return;
    const ad = await this.adDetails(ch.business_id, r.adId);
    const { error } = await db.from('lead_touches').upsert({
      business_id: ch.business_id, customer_id: conv.customer_id, channel_id: ch.id, kind, platform: r.platform,
      external_id: r.externalId, ad_id: r.adId, headline: r.headline ?? null, occurred_at: r.at, ...ad,
    }, { onConflict: 'business_id,kind,external_id', ignoreDuplicates: true });
    if (error) throw error;
  }

  /** Ad → campaign names, with the owner's ads_read token. Best effort: the ad id alone still attributes the lead. */
  private async adDetails(businessId: string, adId: string) {
    try {
      const { data: acc } = await this.admin().from('meta_accounts').select('scopes').eq('business_id', businessId).maybeSingle();
      if (!(acc?.scopes ?? []).includes('ads_read')) return {};
      const { data: sec } = await this.admin().from('meta_account_secrets').select('user_token_enc').eq('business_id', businessId).maybeSingle();
      if (!sec?.user_token_enc) return {};
      const a = await graph<any>(adId, { token: decryptToken(sec.user_token_enc), query: { fields: 'name,adset{id,name},campaign{id,name}' } });
      return { ad_name: a?.name ?? null, adset_id: a?.adset?.id ?? null, adset_name: a?.adset?.name ?? null,
        campaign_id: a?.campaign?.id ?? null, campaign_name: a?.campaign?.name ?? null };
    } catch { return {}; }
  }

  private async notify(businessId: string, assigned: string | null, n: { titleEn: string; titleAr: string; bodyEn: string; bodyAr: string }, data: Record<string, string>) {
    const owner = await this.notifications.ownerOf(businessId);
    const targets = new Set([assigned, owner].filter(Boolean) as string[]);
    for (const u of targets) await this.notifications.sendToUser(u, n, data, businessId).catch(() => undefined);
  }

  // ── AI agent (Python service) ─────────────────────────────────────────────
  agentReady() { const c = metaConfig(); return !!(c.agentUrl && c.agentKey); }

  private readonly agentRuns = new Map<string, Promise<void>>();

  /**
   * Answers a new customer message after the webhook response. Runs for one chat are queued, so
   * a burst of messages gets one reply (the next run sees the AI already answered and skips).
   */
  deferAgent(ch: Channel, conversationId: string, mode: 'auto' | 'suggest'): Promise<void> {
    const prev = this.agentRuns.get(conversationId) ?? Promise.resolve();
    const next = runInBackground(`ai reply ${conversationId}`, () => prev.then(() => this.runAgent(ch, conversationId, mode)));
    this.agentRuns.set(conversationId, next);
    void next.finally(() => { if (this.agentRuns.get(conversationId) === next) this.agentRuns.delete(conversationId); });
    return next;
  }

  /** Asks the AI agent. auto → sends when confident; suggest → leaves a draft for a person to approve. */
  private async runAgent(ch: Channel, conversationId: string, mode: 'auto' | 'suggest', force = false): Promise<AgentRun> {
    if (!this.agentReady()) return { kind: 'skipped' };
    const c = metaConfig();
    const db = this.admin();
    const [{ data: biz }, { data: products }, { data: msgs }, { data: conv }] = await Promise.all([
      db.from('businesses').select('name, default_currency').eq('id', ch.business_id).single(),
      db.from('products').select('*').eq('business_id', ch.business_id).limit(60),
      db.from('social_messages').select('direction, body, status').eq('conversation_id', conversationId).in('status', ['received', 'sent', 'delivered', 'read']).not('body', 'is', null).order('created_at', { ascending: false }).limit(12),
      db.from('social_conversations').select('display_name, last_inbound_at, customer_id').eq('id', conversationId).single(),
    ]);
    // The agent trims further (8 messages × 500 chars) to stay inside the AI provider's per-minute token budget.
    const history = (msgs ?? []).reverse().map((m: any) => ({ role: m.direction === 'in' ? 'customer' : 'business', text: String(m.body).slice(0, 1000) }));
    // Automatic runs answer a new customer message; a manual "suggest" may also draft a follow-up.
    if (!history.some((h) => h.role === 'customer') || (!force && history[history.length - 1].role !== 'customer')) return { kind: 'skipped' };
    const lastCustomer = [...history].reverse().find((h) => h.role === 'customer')?.text ?? '';
    // Sales mode: the owner's brief + playbook + matching knowledge + what we know about this lead.
    // Service role here (webhook), so every read inside is pinned to the channel's business id.
    const customerId = (conv as any)?.customer_id ?? null;
    const sales = await salesBlock(db, ch.business_id, history as ReplyTurn[], customerId);
    const payload = {
      channel: ch.platform,
      business: { name: biz?.name ?? 'Business', currency: biz?.default_currency ?? 'EGP', instructions: ch.ai_instructions ?? undefined },
      customer_name: conv?.display_name ?? undefined,
      catalog: catalogFrom(products),
      messages: history,
      language: replyLanguage(lastCustomer),
      ...(sales ? { sales } : {}),
    };
    const res = await this.callAgent(`${c.agentUrl}/v1/reply`, c.agentKey!, payload);
    if (!res.ok) {
      // Never fail silently: the chat would sit unanswered with nothing on screen.
      // A manual "Suggest reply" shows the error to the person who clicked instead.
      if (!force) await this.agentFailed(ch, conversationId, mode, res.reason, replyLanguage(lastCustomer) ?? 'ar');
      return { kind: 'failed', reason: res.reason };
    }
    const a = res.data;
    const willSend = mode === 'auto' && !a.handoff && a.confidence >= 0.6 && Date.now() - Date.parse(conv?.last_inbound_at ?? '') < WINDOW_MS;
    await db.from('usage_events').insert({
      business_id: ch.business_id, source: 'ai', kind: willSend ? 'ai_reply' : 'ai_suggest', category: a.usage?.model ?? 'ai',
      billable: true, units: 1, input_tokens: a.usage?.input_tokens ?? 0, output_tokens: a.usage?.output_tokens ?? 0,
      cost_usd: aiCost(a.usage?.input_tokens ?? 0, a.usage?.output_tokens ?? 0),
    });
    const salesResult = readSalesResult(a);
    // Server verdict (fit / score / stage from the lead's answers, never the model's say-so).
    const verdict = salesResult.model && customerId ? await this.qualified(ch.business_id, customerId, conversationId, salesResult.model, sales) : null;
    await db.from('social_conversations').update({
      ai_summary: {
        intent: a.intent, interest: a.lead?.interest ?? null, budget: a.lead?.budget ?? null, name: a.lead?.name ?? null, handoff: !!a.handoff, reason: a.handoff_reason ?? null, at: new Date().toISOString(),
        ...(verdict ? { fit: verdict.fit, fit_score: verdict.fit_score, stage: verdict.stage, next_action: verdict.next_action?.type ?? null } : {}),
      },
      ...(a.handoff ? { ai_paused: true } : {}),
    }).eq('id', conversationId);
    // Business actions on the live path: hand-off routing, trial link, discount approval — through the
    // narrow webhook port (S2: service role pinned to ch.business_id; the service key is never a "user token").
    // Autonomy comes from the owner's profile with channelAuto from THIS channel row, never from the model.
    const channelAuto = ch.ai_mode === 'auto';
    let reply: string | null = a.reply ?? null;
    let holdForOwner = false;
    // Same list the simulator reports (plannedActions); here it runs. Nothing planned → no lookups.
    let planned = plannedActions(a, verdict, lastCustomer, { customerId, conversationId });
    const dealId = planned.length && customerId ? await this.dealFor(ch.business_id, customerId) : null;
    if (dealId) planned = plannedActions(a, verdict, lastCustomer, { customerId, conversationId, dealId });
    // F1: the reply may promise a link only when the SERVER's next step is a link (it reaches real leads on auto channels).
    reply = guardLinkPromise(reply, a.handoff ? { type: 'handoff' } : (verdict?.next_action ?? salesResult.nextAction));
    for (const p of planned) {
      // Trial link / discount approval need a lead to attach to, and never run while a person is drafting.
      if (p.tool !== 'hand_off_to_human' && (force || !customerId)) continue;
      const r = await this.webhookActions.run(ch.business_id, p.tool, p.args, { channelAuto }).catch((e: unknown) => {
        this.log.warn(`AI action ${p.tool} failed: ${e instanceof Error ? e.message.slice(0, 120) : 'error'}`);
        return null;
      });
      if (p.tool === 'hand_off_to_human' && !r?.executed) await this.plainHandOff(ch.business_id, conversationId, typeof p.args.note === 'string' ? p.args.note : null);
      // G4 / A9 nit: a payment link waits for the owner's OK, so a reply that promises one is held as a draft.
      if (p.tool === 'send_payment_link' && reply && PROMISES_LINK.test(reply)) holdForOwner = true;
      const url = p.tool === 'send_trial_link' && r?.executed ? r.result?.url : null;
      if (typeof url === 'string' && /^https:\/\//.test(url) && reply && !reply.includes(url)) reply = `${reply}\n\n${url}`;
    }
    if (!reply) return { kind: 'ok', a };
    if (willSend && !holdForOwner) {
      try {
        const externalId = await this.deliver(ch, conversationId, reply);
        await db.from('social_messages').insert({ business_id: ch.business_id, conversation_id: conversationId, direction: 'out', author: 'ai', body: reply, external_id: externalId, status: 'sent' });
        await this.afterOutbound(ch.business_id, conversationId, reply, null);
      } catch (e) {
        await db.from('social_messages').insert({ business_id: ch.business_id, conversation_id: conversationId, direction: 'out', author: 'ai', body: reply, status: 'pending_approval', error: e instanceof Error ? e.message.slice(0, 300) : 'send failed' });
        await this.flagChannel(ch.id, e);
      }
    } else {
      await db.from('social_messages').insert({ business_id: ch.business_id, conversation_id: conversationId, direction: 'out', author: 'ai', body: reply, status: 'pending_approval' });
    }
    return { kind: 'ok', a: reply === a.reply ? a : { ...a, reply } };
  }

  /** S2: the webhook's narrow service-role port (built lazily; SmartAssign / Audit are optional lookups). */
  private _webhookActions: WebhookActions | null = null;
  private get webhookActions(): WebhookActions {
    if (!this._webhookActions) {
      const find = <T>(cls: any): T | null => { try { return (this.moduleRef?.get(cls, { strict: false }) as T) ?? null; } catch { return null; } };
      this._webhookActions = new WebhookActions(() => this.admin(), this.notifications, () => find<any>(SmartAssignService), () => find<any>(AuditService),
        // AiModule imports SocialModule → A3's service is resolved at call time, never imported statically.
        async () => { try { const { AgentActionsService } = await import('../ai/agent-actions.service'); return find<any>(AgentActionsService); } catch { return null; } });
    }
    return this._webhookActions;
  }

  /** Last resort when routing failed: tell whoever has the chat (else the owner). */
  private async plainHandOff(b: string, conversationId: string, note: string | null) {
    const { data: cv } = await this.admin().from('social_conversations').select('assigned_user_id, display_name').eq('business_id', b).eq('id', conversationId).single();
    await this.notify(b, cv?.assigned_user_id ?? null, {
      titleEn: 'A customer needs you', titleAr: 'عميل يحتاجك',
      bodyEn: `${cv?.display_name ?? 'A customer'} — the AI handed this chat to your team${note ? `: ${note}` : ''}.`,
      bodyAr: `${cv?.display_name ?? 'عميل'} — حوّل المساعد الذكي المحادثة لفريقك.`,
    }, { type: 'conversation_assigned', kind: 'social_handoff', route: 'social', conversationId });
  }

  /** The lead's open deal (set by A6's chain on lead_qualifications), if any. */
  private async dealFor(b: string, customerId: string): Promise<string | null> {
    try {
      const { data } = await this.admin().from('lead_qualifications').select('deal_id').eq('business_id', b).eq('customer_id', customerId).maybeSingle();
      return typeof (data as any)?.deal_id === 'string' ? (data as any).deal_id : null;
    } catch {
      return null;
    }
  }

  /** Records the server's verdict on the lead and, when it is a fit, starts A6's chain (deal → owner notified). Never throws. */
  private async qualified(businessId: string, customerId: string, conversationId: string, model: ModelQualification, sales: SalesContext | null): Promise<QualificationWrite | null> {
    try {
      const { row, error, verdict } = await recordQualification(this.admin(), { businessId, customerId, conversationId, model, sales, source: 'ai' });
      if (error) { if (!isMissingRelation(error)) this.log.warn(`lead qualification write failed: ${error.code}`); return null; }
      if (row?.fit === 'fit') {
        const chain = this.automation();
        if (chain) {
          void Promise.resolve(chain.onLeadQualified(businessId, customerId, { fit: row.fit, fitScore: row.fit_score, stage: row.stage, offer: row.recommended_offer }))
            .catch((e: unknown) => this.log.warn(`onLeadQualified failed: ${e instanceof Error ? e.name : 'error'}`));
        }
      }
      return verdict;
    } catch (e) {
      this.log.warn(`lead qualification failed: ${e instanceof Error ? e.name : 'error'}`);
      return null;
    }
  }

  private automation(): AutomationService | null {
    try { return this.moduleRef?.get(AutomationService, { strict: false }) ?? null; } catch { return null; }
  }

  /**
   * One agent call, retried once for network errors and 5xx — all inside AGENT_BUDGET_MS. The agent
   * gets the time left as `deadline_s`. A 503 `ai_rate_limited` is NOT retried: the agent already tried
   * the fallback model and any wait that fit, so another try would only stack waits.
   */
  async callAgent(url: string, key: string, payload: Record<string, unknown>): Promise<AgentCall> {
    const start = Date.now();
    let reason: AgentFailure = 'agent_unavailable';
    for (let attempt = 1; attempt <= 2; attempt++) {
      const left = AGENT_BUDGET_MS - (Date.now() - start);
      if (left < AGENT_MIN_ATTEMPT_MS) break;
      const body = JSON.stringify({ ...payload, deadline_s: Math.max(5, Math.floor((left - 2_000) / 1000)) });
      const res = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-agent-key': key },
        signal: AbortSignal.timeout(left), body,
      }).catch((e: unknown) => (e instanceof Error ? e : new Error('network')));
      if (!(res instanceof Error) && res.ok) {
        const data = await res.json().catch(() => null);
        if (data) return { ok: true, data };
        reason = 'agent_unavailable';
        break;
      }
      if (res instanceof Error) {
        reason = res.name === 'TimeoutError' ? 'timeout' : 'agent_unavailable';
        this.log.warn(`agent call failed (attempt ${attempt}): ${reason}`);
        if (reason === 'timeout') break;
      } else {
        const detail = await res.json().then((j: any) => j?.detail, () => undefined);
        this.log.warn(`agent call failed (attempt ${attempt}): ${res.status}${detail ? ` ${detail}` : ''}`);
        if (res.status === 429 || detail === 'ai_rate_limited') return { ok: false, reason: 'ai_busy' };
        reason = res.status === 502 ? 'ai_busy' : 'agent_unavailable';
        if (res.status < 500) break;
      }
      if (attempt === 1) await new Promise((r) => setTimeout(r, 1_000));
    }
    return { ok: false, reason };
  }

  /** The AI could not answer: mark the chat and tell the team, once per inbound message. */
  private async agentFailed(ch: Channel, conversationId: string, mode: 'auto' | 'suggest', reason: AgentFailure, lang: 'ar' | 'en') {
    const db = this.admin();
    const { data: cv } = await db.from('social_conversations').select('ai_summary, assigned_user_id, display_name').eq('id', conversationId).single();
    await db.from('social_conversations').update({
      ai_summary: { ...(cv?.ai_summary ?? {}), error: reason, error_at: new Date().toISOString() },
    }).eq('id', conversationId);
    // A holding reply in the customer's language, as a draft (never sent automatically): the inbox shows
    // it with the reason, and a person sends or edits it with one tap.
    await db.from('social_messages').insert({
      business_id: ch.business_id, conversation_id: conversationId, direction: 'out', author: 'ai',
      body: HOLDING_REPLY[lang], status: 'pending_approval', error: FAILURE_NOTE[reason],
    });
    if (mode !== 'auto') return;
    await this.notify(ch.business_id, cv?.assigned_user_id ?? null, {
      titleEn: 'Raqimo AI couldn\'t answer a chat', titleAr: 'مساعد رقيمو لم يستطع الرد',
      bodyEn: `${cv?.display_name ?? 'A customer'} is waiting — the AI was busy, please reply yourself.`,
      bodyAr: `${cv?.display_name ?? 'عميل'} في الانتظار — المساعد كان مشغولًا، رد عليه بنفسك.`,
    }, { type: 'social_ai_failed', route: 'social', conversationId });
  }

  /** Sends text through the right Meta API. Returns Meta's message id. */
  private async deliver(ch: Channel, conversationId: string, text: string, opts: { humanAgent?: boolean } = {}): Promise<string> {
    const token = await this.tokenFor(ch.id);
    const { data: conv } = await this.admin().from('social_conversations').select('external_user_id').eq('id', conversationId).single();
    const to = conv!.external_user_id;
    if (ch.platform === 'whatsapp') {
      const r = await graph<any>(`${ch.external_id}/messages`, { token, method: 'POST', body: { messaging_product: 'whatsapp', recipient_type: 'individual', ...waTarget(to), type: 'text', text: { preview_url: true, body: text } } });
      return r.messages?.[0]?.id;
    }
    const pageId = ch.page_id ?? ch.external_id;
    try {
      const r = await graph<any>(`${pageId}/messages`, { token, method: 'POST', body: {
        recipient: { id: to }, message: { text },
        ...(opts.humanAgent ? { messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' } : { messaging_type: 'RESPONSE' }),
      } });
      return r.message_id;
    } catch (e) {
      // A refused HUMAN_AGENT tag is the app's missing Human Agent permission, not a broken
      // channel: re-label it so the channel is never flagged "reconnect" for it.
      if (opts.humanAgent && e instanceof GraphError && (e.code === 10 || (e.code !== undefined && e.code >= 200 && e.code <= 299))) {
        throw new GraphError(friendlyGraphError(HUMAN_AGENT_CODE), HUMAN_AGENT_CODE, e.status, e.subcode);
      }
      throw e;
    }
  }

  /** Marks the conversation answered and logs the contact once per day in CRM. */
  private async afterOutbound(businessId: string, conversationId: string, text: string, userId: string | null) {
    const db = this.admin();
    const now = new Date().toISOString();
    const { data: conv } = await db.from('social_conversations').select('customer_id, platform, display_name').eq('id', conversationId).single();
    await db.from('social_conversations').update({ last_message_at: now, last_message_preview: text.slice(0, 140), unread_count: 0 }).eq('id', conversationId);
    if (!conv?.customer_id) return;
    const since = new Date(Date.now() - 12 * 3600_000).toISOString();
    const { count } = await db.from('activities').select('id', { count: 'exact', head: true })
      .eq('business_id', businessId).eq('customer_id', conv.customer_id).eq('kind', ACTIVITY_KIND[conv.platform as Platform]).gte('done_at', since);
    if (!count) {
      await db.from('activities').insert({
        business_id: businessId, customer_id: conv.customer_id, kind: ACTIVITY_KIND[conv.platform as Platform],
        title: `Replied on ${conv.platform === 'whatsapp' ? 'WhatsApp' : conv.platform === 'instagram' ? 'Instagram' : 'Messenger'}`,
        body: text.slice(0, 500), done_at: now, assignee_user_id: userId,
      });
    }
  }

  // ── Inbox (people, through RLS) ───────────────────────────────────────────
  async listConversations(token: string, userId: string, b: string, q: ListConversationsDto) {
    const limit = Math.min(q.limit ?? 50, 100);
    const offset = q.offset ?? 0;
    let x = this.supabase.forUser(token).from('social_conversations').select(CONV_SELECT, { count: 'exact' }).eq('business_id', b);
    if (q.status) x = x.eq('status', q.status);
    if (q.platform) x = x.eq('platform', q.platform);
    if (q.unread) x = x.gt('unread_count', 0);
    if (q.waiting) x = x.not('waiting_since', 'is', null);
    if (q.assigned === 'me') x = x.eq('assigned_user_id', userId);
    if (q.assigned === 'none') x = x.is('assigned_user_id', null);
    const term = searchTerm(q.search);
    if (term) x = x.or(ilikeAny(['display_name', 'last_message_preview', 'external_user_id'], term));
    x = q.sort === 'waiting'
      ? x.order('waiting_since', { ascending: true, nullsFirst: false }).order('last_message_at', { ascending: false, nullsFirst: false })
      : x.order('last_message_at', { ascending: false, nullsFirst: false });
    const { data, error, count } = await x.range(offset, offset + limit - 1);
    if (error) throw dbError(error);
    const rows = (data ?? []).map((c: any) => this.present(c));
    // `total` is kept for clients built before `pagination`.
    return { data: rows, pagination: { total: count ?? 0, limit, offset }, total: count ?? 0 };
  }

  private present(c: any) {
    const last = c.last_inbound_at ? Date.parse(c.last_inbound_at) : 0;
    const open = last && Date.now() - last < WINDOW_MS;
    const waitingMinutes = c.waiting_since ? Math.max(0, Math.floor((Date.now() - Date.parse(c.waiting_since)) / 60_000)) : null;
    return { ...c, waiting_minutes: waitingMinutes, window_open: !!open, window_closes_at: last ? new Date(last + WINDOW_MS).toISOString() : null,
      human_agent_until: c.platform !== 'whatsapp' && last ? new Date(last + HUMAN_AGENT_MS).toISOString() : null };
  }

  async getConversation(token: string, b: string, id: string) {
    const db = this.supabase.forUser(token);
    const { data: conv, error } = await db.from('social_conversations').select(CONV_SELECT).eq('business_id', b).eq('id', id).maybeSingle();
    if (error) throw dbError(error);
    if (!conv) throw new NotFoundException('Conversation not found.');
    const { data: messages, error: e2 } = await db.from('social_messages').select('*').eq('conversation_id', id).is('hidden_at', null).order('created_at', { ascending: true }).limit(200);
    if (e2) throw dbError(e2);
    return { ...this.present(conv), messages };
  }

  async updateConversation(token: string, b: string, id: string, dto: UpdateConversationDto) {
    const patch: Record<string, unknown> = {};
    if (dto.status !== undefined) patch.status = dto.status;
    if (dto.assignedUserId !== undefined) patch.assigned_user_id = dto.assignedUserId;
    if (dto.aiPaused !== undefined) patch.ai_paused = dto.aiPaused;
    if (dto.customerId !== undefined) patch.customer_id = dto.customerId;
    const { data, error } = await this.supabase.forUser(token).from('social_conversations').update(patch).eq('business_id', b).eq('id', id).select(CONV_SELECT).maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Conversation not found.');
    return this.present(data);
  }

  /** Opening a chat clears the unread count and sends WhatsApp read receipts. */
  async markRead(token: string, b: string, id: string) {
    const conv = await this.loadForAgent(token, b, id);
    await this.supabase.forUser(token).from('social_conversations').update({ unread_count: 0 }).eq('business_id', b).eq('id', id);
    if (conv.platform === 'whatsapp') {
      const { data: last } = await this.admin().from('social_messages').select('external_id').eq('conversation_id', id).eq('direction', 'in').order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (last?.external_id) {
        const ch = await this.channel(conv.channel_id);
        await graph(`${ch.external_id}/messages`, { token: await this.tokenFor(ch.id), method: 'POST', body: { messaging_product: 'whatsapp', status: 'read', message_id: last.external_id } }).catch(() => undefined);
      }
    }
    return { ok: true };
  }

  /**
   * A send failed because Meta no longer accepts this channel's token or permissions:
   * record it so the channel shows "reconnect" and owners/admins are told (once).
   * Service role: channel health is Raqimo's state, never written by users.
   */
  private async flagChannel(channelId: string, e: unknown) {
    if (!(e instanceof GraphError) || !e.needsReconnect) return;
    const { error } = await this.admin().rpc('social_channel_health', { p_channel: channelId, p_ok: false, p_code: e.reason, p_message: e.message });
    if (error) this.log.warn(`channel health update failed: ${error.code}`);
  }

  private async loadForAgent(token: string, b: string, id: string) {
    const { data, error } = await this.supabase.forUser(token).from('social_conversations').select('*').eq('business_id', b).eq('id', id).maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Conversation not found.');
    return data;
  }
  private async channel(id: string): Promise<Channel> {
    const { data } = await this.admin().from('social_channels').select('*').eq('id', id).single();
    if (!data || data.status !== 'active') throw new BadRequestException('This channel is disconnected. Reconnect it in Social → Channels.');
    return data as Channel;
  }

  /** A person replies. WhatsApp: only inside 24h; Messenger/Instagram: 24h, then 7 days as a human agent. */
  async send(token: string, userId: string, b: string, id: string, text: string) {
    const conv = await this.loadForAgent(token, b, id);
    const ch = await this.channel(conv.channel_id);
    const age = conv.last_inbound_at ? Date.now() - Date.parse(conv.last_inbound_at) : Infinity;
    if (ch.platform === 'whatsapp' && age > WINDOW_MS) {
      throw new BadRequestException({ error: 'window_closed', message: 'More than 24 hours passed since the customer\'s last message. WhatsApp only allows an approved template now.' });
    }
    if (ch.platform !== 'whatsapp' && age > HUMAN_AGENT_MS) {
      throw new BadRequestException({ error: 'human_agent_window_closed', message: 'More than 7 days passed since the customer\'s last message. Meta doesn\'t allow a reply until they message again.' });
    }
    const db = this.supabase.forUser(token);
    const ins = await db.from('social_messages').insert({ business_id: b, conversation_id: id, direction: 'out', author: 'agent', author_user_id: userId, body: text, status: 'queued' }).select('*').single();
    if (ins.error) throw dbError(ins.error);
    try {
      const externalId = await this.deliver(ch, id, text, { humanAgent: ch.platform !== 'whatsapp' && age > WINDOW_MS });
      const { data } = await db.from('social_messages').update({ status: 'sent', external_id: externalId }).eq('id', ins.data.id).select('*').single();
      await this.afterOutbound(b, id, text, userId);
      return data;
    } catch (e) {
      const msg = e instanceof GraphError ? e.message : 'Could not send the message. Try again.';
      await db.from('social_messages').update({ status: 'failed', error: msg }).eq('id', ins.data.id);
      await this.flagChannel(ch.id, e);
      throw new BadRequestException({ error: e instanceof GraphError ? e.reason : 'send_failed', message: msg });
    }
  }

  async templates(token: string, b: string, id: string) {
    const conv = await this.loadForAgent(token, b, id);
    const ch = await this.channel(conv.channel_id);
    if (ch.platform !== 'whatsapp' || !ch.waba_id) return [];
    const r = await graph<any>(`${ch.waba_id}/message_templates`, { token: await this.tokenFor(ch.id), query: { fields: 'name,status,language,category,components', limit: 100 } })
      .catch((e) => { throw new BadRequestException(e instanceof GraphError ? e.message : 'Could not load templates.'); });
    return (r.data ?? []).filter((t: any) => t.status === 'APPROVED').map((t: any) => ({
      name: t.name, language: t.language, category: String(t.category ?? '').toLowerCase(),
      body: t.components?.find((c: any) => c.type === 'BODY')?.text ?? '',
      params: ((t.components?.find((c: any) => c.type === 'BODY')?.text ?? '').match(/\{\{\d+\}\}/g) ?? []).length,
    }));
  }

  async sendTemplate(token: string, userId: string, b: string, id: string, dto: SendTemplateDto) {
    const conv = await this.loadForAgent(token, b, id);
    const ch = await this.channel(conv.channel_id);
    if (ch.platform !== 'whatsapp') throw new BadRequestException('Templates are a WhatsApp feature.');
    const db = this.supabase.forUser(token);
    const preview = `[${dto.name}] ${(dto.params ?? []).join(' · ')}`.trim();
    const ins = await db.from('social_messages').insert({ business_id: b, conversation_id: id, direction: 'out', author: 'agent', author_user_id: userId, kind: 'template', template_name: dto.name, body: preview, status: 'queued' }).select('*').single();
    if (ins.error) throw dbError(ins.error);
    try {
      const r = await graph<any>(`${ch.external_id}/messages`, { token: await this.tokenFor(ch.id), method: 'POST', body: {
        messaging_product: 'whatsapp', ...waTarget(conv.external_user_id), type: 'template',
        template: { name: dto.name, language: { code: dto.language }, ...(dto.params?.length ? { components: [{ type: 'body', parameters: dto.params.map((t) => ({ type: 'text', text: t })) }] } : {}) },
      } });
      const { data } = await db.from('social_messages').update({ status: 'sent', external_id: r.messages?.[0]?.id }).eq('id', ins.data.id).select('*').single();
      await this.afterOutbound(b, id, preview, userId);
      return data;
    } catch (e) {
      const msg = e instanceof GraphError ? e.message : 'Could not send the template.';
      await db.from('social_messages').update({ status: 'failed', error: msg }).eq('id', ins.data.id);
      await this.flagChannel(ch.id, e);
      throw new BadRequestException({ error: e instanceof GraphError ? e.reason : 'send_failed', message: msg });
    }
  }

  /**
   * Scheduled (no user) WhatsApp template to a customer's number, e.g. a payment reminder. It lands in the
   * customer's chat like any outbound template, so replies come back to the inbox. Throws GraphError on failure.
   */
  async sendSystemTemplate(o: { businessId: string; channelId: string; to: string; template: string; language: string; params: string[];
    customerId?: string | null; displayName?: string | null }) {
    const ch = await this.channel(o.channelId);
    if (ch.business_id !== o.businessId || ch.platform !== 'whatsapp') throw new BadRequestException('Pick a WhatsApp number of this business.');
    const db = this.admin();
    let { data: conv } = await db.from('social_conversations').select('id').eq('channel_id', ch.id).eq('external_user_id', o.to).maybeSingle();
    if (!conv) {
      const ins = await db.from('social_conversations').insert({ business_id: ch.business_id, channel_id: ch.id, platform: 'whatsapp',
        external_user_id: o.to, display_name: o.displayName ?? null, customer_id: o.customerId ?? null }).select('id').single();
      if (ins.error && ins.error.code !== '23505') throw ins.error;
      conv = ins.data ?? (await db.from('social_conversations').select('id').eq('channel_id', ch.id).eq('external_user_id', o.to).single()).data;
    }
    const preview = `[${o.template}] ${o.params.join(' · ')}`.trim();
    const msg = await db.from('social_messages').insert({ business_id: ch.business_id, conversation_id: conv!.id, direction: 'out', author: 'agent',
      kind: 'template', template_name: o.template, body: preview, status: 'queued' }).select('id').single();
    if (msg.error) throw msg.error;
    try {
      const r = await graph<any>(`${ch.external_id}/messages`, { token: await this.tokenFor(ch.id), method: 'POST', body: {
        messaging_product: 'whatsapp', to: o.to, type: 'template',
        template: { name: o.template, language: { code: o.language }, components: [{ type: 'body', parameters: o.params.map((t) => ({ type: 'text', text: t })) }] },
      } });
      await db.from('social_messages').update({ status: 'sent', external_id: r.messages?.[0]?.id }).eq('id', msg.data.id);
      await this.afterOutbound(ch.business_id, conv!.id, preview, null);
      return { conversationId: conv!.id };
    } catch (e) {
      await db.from('social_messages').update({ status: 'failed', error: e instanceof GraphError ? e.message : 'send_failed' }).eq('id', msg.data.id);
      await this.flagChannel(ch.id, e);
      throw e;
    }
  }

  /** Approve an AI draft (optionally edited): it is sent as the person who approved it. */
  async approveDraft(token: string, userId: string, b: string, messageId: string, text?: string) {
    const db = this.supabase.forUser(token);
    const { data: m, error } = await db.from('social_messages').select('*').eq('business_id', b).eq('id', messageId).maybeSingle();
    if (error) throw dbError(error);
    if (!m || m.author !== 'ai' || m.status !== 'pending_approval') throw new NotFoundException('Draft not found.');
    const body = (text ?? m.body ?? '').trim();
    if (!body) throw new BadRequestException('The reply is empty.');
    await db.from('social_messages').update({ status: 'discarded' }).eq('id', messageId);
    return this.send(token, userId, b, m.conversation_id, body);
  }

  async discardDraft(token: string, b: string, messageId: string) {
    const { data, error } = await this.supabase.forUser(token).from('social_messages').update({ status: 'discarded' })
      .eq('business_id', b).eq('id', messageId).eq('author', 'ai').eq('status', 'pending_approval').select('id').maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Draft not found.');
    return { ok: true };
  }

  /** Ask the AI for a suggested reply now (does not send). */
  async draftNow(token: string, b: string, id: string) {
    if (!this.agentReady()) throw new BadRequestException('The Raqimo AI agent is not connected yet (AI_AGENT_URL / AI_AGENT_KEY).');
    const conv = await this.loadForAgent(token, b, id);
    const ch = await this.channel(conv.channel_id);
    const r = await this.runAgent(ch, id, 'suggest', true);
    if (r.kind === 'skipped') throw new BadRequestException('The customer has not sent a message in this chat yet.');
    if (r.kind === 'failed') {
      throw new ServiceUnavailableException({ error: r.reason, message: r.reason === 'ai_busy'
        ? 'Raqimo AI is at capacity right now. Try again in about a minute, or reply yourself.'
        : 'Raqimo AI could not answer right now. Try again, or reply yourself.' });
    }
    return { ok: true, handoff: !!r.a.handoff };
  }

  // ── Native chat actions ───────────────────────────────────────────────────
  private windowCheck(ch: Channel, conv: any) {
    const age = conv.last_inbound_at ? Date.now() - Date.parse(conv.last_inbound_at) : Infinity;
    if (ch.platform === 'whatsapp' && age > WINDOW_MS) {
      throw new BadRequestException({ error: 'window_closed', message: 'More than 24 hours passed since the customer\'s last message. WhatsApp only allows an approved template now.' });
    }
    if (ch.platform !== 'whatsapp' && age > HUMAN_AGENT_MS) {
      throw new BadRequestException({ error: 'human_agent_window_closed', message: 'More than 7 days passed since the customer\'s last message. Meta doesn\'t allow a reply until they message again.' });
    }
    return age;
  }

  /**
   * React to a customer's message. Meta sends it to the customer's phone.
   * Instagram only supports ❤️; Messenger a fixed set; WhatsApp any emoji.
   * `emoji` null removes our reaction.
   */
  async react(token: string, b: string, messageId: string, emoji: string | null) {
    await this.ensureRole(token, b, ['owner', 'admin', 'sales']);
    const { data: m, error } = await this.supabase.forUser(token).from('social_messages')
      .select('id, conversation_id, external_id, direction').eq('business_id', b).eq('id', messageId).maybeSingle();
    if (error) throw dbError(error);
    if (!m) throw new NotFoundException('Message not found.');
    if (m.direction !== 'in' || !m.external_id) throw new BadRequestException('You can react to customer messages only.');
    const { data: conv } = await this.admin().from('social_conversations').select('channel_id, external_user_id, last_inbound_at').eq('id', m.conversation_id).single();
    const ch = await this.channel(conv!.channel_id);
    this.windowCheck(ch, conv);
    const token2 = await this.tokenFor(ch.id);
    try {
      if (ch.platform === 'whatsapp') {
        await graph(`${ch.external_id}/messages`, { token: token2, method: 'POST', body: {
          messaging_product: 'whatsapp', recipient_type: 'individual', ...waTarget(conv!.external_user_id), type: 'reaction',
          reaction: { message_id: m.external_id, emoji: emoji ?? '' } } });
      } else {
        const name = emoji ? REACTION_NAME[emoji] : undefined;
        if (emoji && (!name || (ch.platform === 'instagram' && name !== 'love'))) {
          throw new BadRequestException(ch.platform === 'instagram' ? 'Instagram only supports ❤️ reactions.' : 'Messenger does not support this reaction.');
        }
        await graph(`${ch.page_id ?? ch.external_id}/messages`, { token: token2, method: 'POST', body: {
          recipient: { id: conv!.external_user_id }, sender_action: emoji ? 'react' : 'unreact',
          payload: { message_id: m.external_id, ...(name ? { reaction: name } : {}) } } });
      }
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      await this.flagChannel(ch.id, e);
      throw new BadRequestException(e instanceof GraphError ? e.message : 'Could not send the reaction.');
    }
    await this.admin().from('social_messages').update({ reaction: emoji }).eq('id', m.id);
    return { id: m.id, reaction: emoji };
  }

  /** "Delete for me": hides the message in Raqimo. Meta has no API to unsend from the customer's phone. */
  async hideMessage(token: string, b: string, messageId: string) {
    await this.ensureRole(token, b, ['owner', 'admin', 'sales']);
    const { data: m } = await this.supabase.forUser(token).from('social_messages').select('id').eq('business_id', b).eq('id', messageId).maybeSingle();
    if (!m) throw new NotFoundException('Message not found.');
    await this.admin().from('social_messages').update({ hidden_at: new Date().toISOString() }).eq('id', m.id);
    return { id: m.id, hidden: true };
  }

  /** Step 1 of sending a file: a short-lived signed upload URL in the public social-media bucket. */
  async attachmentUploadUrl(token: string, b: string, conversationId: string, contentType: string) {
    await this.ensureRole(token, b, ['owner', 'admin', 'sales']);
    await this.loadForAgent(token, b, conversationId);
    const ext = ATTACH_EXT[contentType];
    if (!ext) throw new BadRequestException('This file type is not supported. Send an image, PDF, MP4 video or MP3/OGG audio.');
    const path = `${b}/${conversationId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const { data, error } = await this.admin().storage.from(ATTACH_BUCKET).createSignedUploadUrl(path);
    if (error || !data) throw new BadRequestException('Could not start the upload. Try again.');
    return { signedUrl: data.signedUrl, storagePath: path };
  }

  /** Step 2: send the uploaded file to the customer (and an optional caption). */
  async sendAttachment(token: string, userId: string, b: string, conversationId: string, storagePath: string, caption?: string, fileName?: string) {
    if (!storagePath.startsWith(`${b}/${conversationId}/`) || storagePath.includes('..')) throw new BadRequestException('That file does not belong to this chat.');
    const ext = storagePath.split('.').pop() ?? '';
    const kind = ATTACH_KIND[ext];
    if (!kind) throw new BadRequestException('Unsupported file.');
    const conv = await this.loadForAgent(token, b, conversationId);
    const ch = await this.channel(conv.channel_id);
    const age = this.windowCheck(ch, conv);
    const url = this.admin().storage.from(ATTACH_BUCKET).getPublicUrl(storagePath).data.publicUrl;
    const text = caption?.trim() || null;
    const db = this.supabase.forUser(token);
    const ins = await db.from('social_messages').insert({ business_id: b, conversation_id: conversationId, direction: 'out', author: 'agent', author_user_id: userId, kind, body: text, media_url: url, status: 'queued' }).select('*').single();
    if (ins.error) throw dbError(ins.error);
    try {
      const t = await this.tokenFor(ch.id);
      let externalId: string;
      if (ch.platform === 'whatsapp') {
        const media: Record<string, unknown> = { link: url };
        if (text && kind !== 'audio') media.caption = text;
        if (kind === 'document') media.filename = (fileName || `file.${ext}`).slice(0, 120);
        const r = await graph<any>(`${ch.external_id}/messages`, { token: t, method: 'POST', body: { messaging_product: 'whatsapp', recipient_type: 'individual', ...waTarget(conv.external_user_id), type: kind, [kind]: media } });
        externalId = r.messages?.[0]?.id;
      } else {
        const tag = age > WINDOW_MS ? { messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' } : { messaging_type: 'RESPONSE' };
        const r = await graph<any>(`${ch.page_id ?? ch.external_id}/messages`, { token: t, method: 'POST', body: {
          recipient: { id: conv.external_user_id }, message: { attachment: { type: kind === 'document' ? 'file' : kind, payload: { url, is_reusable: true } } }, ...tag } });
        externalId = r.message_id;
        if (text) await this.deliver(ch, conversationId, text, { humanAgent: age > WINDOW_MS });
      }
      const { data } = await db.from('social_messages').update({ status: 'sent', external_id: externalId }).eq('id', ins.data.id).select('*').single();
      await this.afterOutbound(b, conversationId, text ?? `[${kind}]`, userId);
      return data;
    } catch (e) {
      const msg = e instanceof GraphError ? e.message : 'Could not send the file. Try again.';
      await db.from('social_messages').update({ status: 'failed', error: msg }).eq('id', ins.data.id);
      await this.flagChannel(ch.id, e);
      throw new BadRequestException({ error: e instanceof GraphError ? e.reason : 'send_failed', message: msg });
    }
  }

  /**
   * Profile photos for the chats on screen. Meta's links expire, so each is
   * refreshed at most once a day; WhatsApp's Cloud API has no profile photos.
   */
  async avatars(token: string, b: string, ids: string[]) {
    const { data, error } = await this.supabase.forUser(token).from('social_conversations')
      .select('id, channel_id, platform, external_user_id, avatar_url, avatar_checked_at').eq('business_id', b).in('id', ids.slice(0, 100));
    if (error) throw dbError(error);
    const out: Record<string, string | null> = {};
    const stale = (data ?? []).filter((c: any) => c.platform !== 'whatsapp' && (!c.avatar_checked_at || Date.now() - Date.parse(c.avatar_checked_at) > 86_400_000));
    const tokens = new Map<string, string>();
    for (const c of stale.slice(0, 20) as any[]) {
      let url: string | null = c.avatar_url ?? null;
      try {
        if (!tokens.has(c.channel_id)) tokens.set(c.channel_id, await this.tokenFor(c.channel_id));
        const p = await graph<any>(c.external_user_id, { token: tokens.get(c.channel_id)!, query: { fields: 'profile_pic' } });
        url = typeof p?.profile_pic === 'string' ? p.profile_pic.slice(0, 2048) : null;
      } catch { /* no permission or the person blocked it: keep what we had */ }
      await this.admin().from('social_conversations').update({ avatar_url: url, avatar_checked_at: new Date().toISOString() }).eq('id', c.id);
      c.avatar_url = url;
    }
    for (const c of (data ?? []) as any[]) out[c.id] = c.avatar_url ?? null;
    return out;
  }

  async ensureRole(token: string, b: string, roles: string[]) {
    const { data } = await this.supabase.forUser(token).rpc('has_business_role', { p_business_id: b, p_roles: roles });
    if (!data) throw new ForbiddenException('You do not have permission to do this.');
  }
}

import { Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { SupabaseService } from '../../supabase/supabase.service';
import { decryptToken, graph, whatsappCost } from './meta';
import { InboundEvent, leadFields, LeadEvent, parseWebhook, phoneKey, Platform, PostActivityEvent, ReactionEvent, ReferralEvent, StatusEvent } from './webhook-parse';

const SOURCE: Record<Platform, string> = { whatsapp: 'whatsapp', messenger: 'facebook', instagram: 'instagram' };
export type Channel = { id: string; business_id: string; platform: Platform; external_id: string; page_id: string | null; waba_id: string | null; name: string; ai_mode: 'off' | 'suggest' | 'auto'; ai_instructions: string | null };
type WebhookLog = { business_id: string; entity_type: 'webhook'; entity_id: string; kind: string; actor_user_id: null; data: Record<string, unknown> };

/** What the incoming side needs from the inbox. */
export interface InboundPort {
  admin(): ReturnType<SupabaseService['admin']>;
  tokenFor(channelId: string): Promise<string>;
  deferAgent(ch: Channel, conversationId: string, mode: 'auto' | 'suggest'): Promise<void>;
  notify(businessId: string, assigned: string | null, n: { titleEn: string; titleAr: string; bodyEn: string; bodyAr: string }, data: Record<string, string>): Promise<void>;
}

/**
 * Turns verified Meta webhook events into conversations, messages and leads.
 * Runs with the service role (there is no user): every query is pinned to the
 * business of the channel the event arrived on. One failing event never stops the rest.
 */
export class SocialInbound {
  private readonly log = new Logger('Social');
  constructor(private readonly port: InboundPort) {}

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
      const { error } = await this.port.admin().from('business_events').insert(logs);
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
    const { data } = await this.port.admin().from('social_channels').select('*').eq('platform', platform).eq('external_id', externalId).eq('status', 'active').maybeSingle();
    return (data as Channel) ?? null;
  }

  private async onInbound(e: InboundEvent, logs?: WebhookLog[]) {
    const ch = await this.channelBy(e.platform, e.channelExternalId);
    if (!ch) return;
    logs?.push(this.logRow(ch, 'message', { kind: e.kind }));
    const db = this.port.admin();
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
      await this.port.notify(ch.business_id, conv.assigned_user_id, {
        titleEn: isNew ? `New ${net} lead` : `New ${net} message`, titleAr: isNew ? `عميل جديد من ${net}` : `رسالة جديدة على ${net}`,
        bodyEn: `${who}: ${preview.slice(0, 90)}`, bodyAr: `${who}: ${preview.slice(0, 90)}`,
      }, { type: 'social_message', route: 'social', conversationId: conv.id });
    }
    if (e.kind === 'text' && e.body && ch.ai_mode !== 'off' && !conv.ai_paused) {
      // Meta wants 200 within 5 s (developers.facebook.com/docs/messenger-platform/webhooks); the AI takes
      // longer, so it runs after the response (waitUntil on Vercel).
      this.port.deferAgent(ch, conv.id, ch.ai_mode === 'auto' ? 'auto' : 'suggest');
    }
  }

  private async profileName(ch: Channel, userId: string): Promise<string | null> {
    if (ch.platform === 'whatsapp') return null;
    try {
      const token = await this.port.tokenFor(ch.id);
      const p = await graph<any>(userId, { token, query: { fields: ch.platform === 'instagram' ? 'name,username' : 'name' } });
      return p?.name || (p?.username ? `@${p.username}` : null);
    } catch { return null; }
  }

  /** Every new chat is a lead in CRM unless we already know the person. */
  async findOrCreateLead(ch: Channel, userId: string, name: string | null): Promise<string | null> {
    const db = this.port.admin();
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
    const db = this.port.admin();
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
    await this.port.admin().from('social_messages').update({ customer_reaction: r.emoji })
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
    await this.port.notify(ch.business_id, null, n, { type: a.item === 'comment' ? 'social_comment' : 'social_reaction', route: 'social-publishing', ...(a.postId ? { postId: a.postId } : {}) });
  }

  private async findContact(businessId: string, key: string | null, email: string | null | undefined): Promise<string | null> {
    const db = this.port.admin();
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
    const db = this.port.admin();
    const claim = await db.from('lead_touches').upsert({
      business_id: ch.business_id, channel_id: ch.id, kind: 'lead_form', platform: 'facebook', external_id: l.leadgenId,
      form_id: l.formId ?? null, ad_id: l.adId ?? null,
    }, { onConflict: 'business_id,kind,external_id', ignoreDuplicates: true }).select('id');
    if (claim.error) throw claim.error;
    const touchId = claim.data?.[0]?.id as string | undefined;
    if (!touchId) return; // already handled
    try {
      const token = await this.port.tokenFor(ch.id);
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
      await this.port.notify(ch.business_id, null, {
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
  async onReferral(r: ReferralEvent) {
    const ch = await this.channelBy(r.platform, r.channelExternalId);
    if (!ch) return;
    const db = this.port.admin();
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
      const { data: acc } = await this.port.admin().from('meta_accounts').select('scopes').eq('business_id', businessId).maybeSingle();
      if (!(acc?.scopes ?? []).includes('ads_read')) return {};
      const { data: sec } = await this.port.admin().from('meta_account_secrets').select('user_token_enc').eq('business_id', businessId).maybeSingle();
      if (!sec?.user_token_enc) return {};
      const a = await graph<any>(adId, { token: decryptToken(sec.user_token_enc), query: { fields: 'name,adset{id,name},campaign{id,name}' } });
      return { ad_name: a?.name ?? null, adset_id: a?.adset?.id ?? null, adset_name: a?.adset?.name ?? null,
        campaign_id: a?.campaign?.id ?? null, campaign_name: a?.campaign?.name ?? null };
    } catch { return {}; }
  }
}

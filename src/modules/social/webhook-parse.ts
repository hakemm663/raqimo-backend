/** Normalises Meta webhook payloads (WhatsApp Cloud API, Messenger, Instagram, Lead Ads). Pure — unit tested. */

export type Platform = 'whatsapp' | 'messenger' | 'instagram';
export type MsgKind = 'text' | 'image' | 'audio' | 'video' | 'document' | 'sticker' | 'location' | 'template' | 'other';

export interface InboundEvent {
  platform: Platform; channelExternalId: string; userId: string; name?: string;
  externalId: string; kind: MsgKind; body: string | null; at: string;
  /** Messenger / Instagram attachment link (Meta CDN; WhatsApp media needs a token, so not here). */
  mediaUrl?: string;
}
/** The customer reacted to a message (emoji null = removed). */
export interface ReactionEvent { platform: Platform; channelExternalId: string; externalId: string; emoji: string | null }
/** Someone commented on / reacted to one of the business's posts. */
export interface PostActivityEvent { platform: Platform; channelExternalId: string; item: 'comment' | 'reaction'; name: string | null; text: string | null; postId: string | null }
export interface StatusEvent {
  platform: Platform; channelExternalId: string; externalId: string; recipient?: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  pricing?: { billable: boolean; category?: string; type?: string };
  error?: string;
}
export interface LeadEvent { pageId: string; leadgenId: string; formId?: string; adId?: string }
/** The person came from an ad (click-to-WhatsApp / click-to-Messenger / Instagram). */
export interface ReferralEvent {
  platform: Platform; channelExternalId: string; userId: string; adId: string;
  externalId: string; headline?: string; at: string;
}
export interface ParsedWebhook { inbound: InboundEvent[]; statuses: StatusEvent[]; leads: LeadEvent[]; referrals: ReferralEvent[]; reactions: ReactionEvent[]; posts: PostActivityEvent[] }

const iso = (ts: unknown) => {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return new Date().toISOString();
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
};
const clip = (s: unknown, n = 4096) => (typeof s === 'string' && s.length ? s.slice(0, n) : null);

function whatsappMessage(m: any): { kind: MsgKind; body: string | null } {
  switch (m?.type) {
    case 'text': return { kind: 'text', body: clip(m.text?.body) };
    case 'interactive': return { kind: 'text', body: clip(m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title) };
    case 'button': return { kind: 'text', body: clip(m.button?.text) };
    case 'image': case 'video': case 'document': return { kind: m.type, body: clip(m[m.type]?.caption) };
    case 'audio': return { kind: 'audio', body: null };
    case 'sticker': return { kind: 'sticker', body: null };
    case 'location': return { kind: 'location', body: clip([m.location?.name, m.location?.address].filter(Boolean).join(' · ')) };
    default: return { kind: 'other', body: null };
  }
}

function messengerMessage(m: any): { kind: MsgKind; body: string | null } {
  if (m?.text) return { kind: 'text', body: clip(m.text) };
  const a = m?.attachments?.[0];
  const t = a?.type as string | undefined;
  if (t === 'image' || t === 'video' || t === 'audio') return { kind: t, body: null };
  if (t === 'file') return { kind: 'document', body: null };
  if (t === 'location') return { kind: 'location', body: null };
  return { kind: 'other', body: null };
}

export function parseWebhook(payload: any): ParsedWebhook {
  const out: ParsedWebhook = { inbound: [], statuses: [], leads: [], referrals: [], reactions: [], posts: [] };
  const entries: any[] = Array.isArray(payload?.entry) ? payload.entry : [];

  if (payload?.object === 'whatsapp_business_account') {
    for (const e of entries) for (const ch of e?.changes ?? []) {
      if (ch?.field !== 'messages') continue;
      const v = ch.value ?? {};
      const pnid = String(v.metadata?.phone_number_id ?? '');
      if (!pnid) continue;
      // Since April 2026 a user with a WhatsApp username may arrive without a phone number: `from` / `wa_id` can be
      // omitted, while the business-scoped user id (`from_user_id` / `contacts[].user_id`) is always present
      // (developers.facebook.com/docs/whatsapp/business-scoped-user-ids). Key on whichever we get, phone first.
      const names = new Map<string, string>();
      for (const c of v.contacts ?? []) {
        const n = String(c?.profile?.name ?? c?.profile?.username ?? '');
        if (c?.wa_id) names.set(String(c.wa_id), n);
        if (c?.user_id) names.set(String(c.user_id), n);
      }
      for (const m of v.messages ?? []) {
        const from = m?.from ?? m?.from_user_id;
        if (!m?.id || !from) continue;
        if (m.type === 'reaction') {
          if (m.reaction?.message_id) out.reactions.push({ platform: 'whatsapp', channelExternalId: pnid, externalId: String(m.reaction.message_id), emoji: clip(m.reaction.emoji, 16) });
          continue;
        }
        const { kind, body } = whatsappMessage(m);
        out.inbound.push({ platform: 'whatsapp', channelExternalId: pnid, userId: String(from), name: names.get(String(from)) || undefined,
          externalId: String(m.id), kind, body, at: iso(m.timestamp) });
        const r = m.referral;
        if (r?.source_type === 'ad' && r.source_id) {
          out.referrals.push({ platform: 'whatsapp', channelExternalId: pnid, userId: String(from), adId: String(r.source_id).slice(0, 100),
            externalId: String(r.ctwa_clid ?? m.id).slice(0, 200), headline: clip(r.headline, 200) ?? undefined, at: iso(m.timestamp) });
        }
      }
      for (const s of v.statuses ?? []) {
        if (!s?.id || !['sent', 'delivered', 'read', 'failed'].includes(s.status)) continue;
        out.statuses.push({
          platform: 'whatsapp', channelExternalId: pnid, externalId: String(s.id), recipient: s.recipient_id ? String(s.recipient_id) : undefined,
          status: s.status,
          pricing: s.pricing ? { billable: !!s.pricing.billable, category: s.pricing.category, type: s.pricing.type } : undefined,
          error: s.errors?.[0] ? clip(s.errors[0].title ?? s.errors[0].message, 300) ?? undefined : undefined,
        });
      }
    }
  }

  if (payload?.object === 'page' || payload?.object === 'instagram') {
    const platform: Platform = payload.object === 'page' ? 'messenger' : 'instagram';
    for (const e of entries) {
      const owner = String(e?.id ?? '');
      for (const ev of e?.messaging ?? []) {
        const m = ev?.message;
        if (m && !m.is_echo && m.mid && ev.sender?.id && String(ev.sender.id) !== owner) {
          const { kind, body } = messengerMessage(m);
          const url = m.attachments?.[0]?.payload?.url;
          out.inbound.push({ platform, channelExternalId: owner, userId: String(ev.sender.id), externalId: String(m.mid), kind, body, at: iso(ev.timestamp),
            ...(typeof url === 'string' && /^https:\/\//.test(url) ? { mediaUrl: url.slice(0, 2048) } : {}) });
        }
        if (ev?.postback?.title && ev.sender?.id && String(ev.sender.id) !== owner) {
          out.inbound.push({ platform, channelExternalId: owner, userId: String(ev.sender.id),
            externalId: String(ev.postback.mid ?? `pb_${ev.sender.id}_${ev.timestamp}`), kind: 'text', body: clip(ev.postback.title), at: iso(ev.timestamp) });
        }
        // Ad referral: on the first message, a Get Started postback, or a standalone referral event.
        const ref = ev?.referral ?? ev?.postback?.referral ?? m?.referral;
        if (ref?.source === 'ADS' && ref.ad_id && ev.sender?.id && String(ev.sender.id) !== owner) {
          out.referrals.push({ platform, channelExternalId: owner, userId: String(ev.sender.id), adId: String(ref.ad_id).slice(0, 100),
            externalId: String(m?.mid ?? `${ev.sender.id}:${ref.ad_id}:${ev.timestamp ?? ''}`).slice(0, 200),
            headline: clip(ref.ads_context_data?.ad_title, 200) ?? undefined, at: iso(ev.timestamp) });
        }
        for (const mid of ev?.delivery?.mids ?? []) out.statuses.push({ platform, channelExternalId: owner, externalId: String(mid), status: 'delivered' });
        if (ev?.reaction?.mid && ev.sender?.id && String(ev.sender.id) !== owner) {
          out.reactions.push({ platform, channelExternalId: owner, externalId: String(ev.reaction.mid),
            emoji: ev.reaction.action === 'unreact' ? null : clip(ev.reaction.emoji ?? (ev.reaction.reaction === 'love' ? '❤️' : ev.reaction.reaction), 16) });
        }
        if (ev?.read?.mid) out.statuses.push({ platform, channelExternalId: owner, externalId: String(ev.read.mid), status: 'read' });
      }
      for (const ch of e?.changes ?? []) {
        const v = ch?.value ?? {};
        // Page feed: a new comment or reaction on a post (not the Page's own activity).
        if (platform === 'messenger' && ch?.field === 'feed' && v.verb === 'add' && (v.item === 'comment' || v.item === 'reaction') && String(v.from?.id ?? '') !== owner) {
          out.posts.push({ platform, channelExternalId: owner, item: v.item, name: clip(v.from?.name, 120), text: v.item === 'comment' ? clip(v.message, 200) : clip(v.reaction_type, 20), postId: v.post_id ? String(v.post_id) : null });
        }
        // Instagram: a comment on a post or reel.
        if (platform === 'instagram' && ch?.field === 'comments' && v.id) {
          out.posts.push({ platform, channelExternalId: owner, item: 'comment', name: clip(v.from?.username ? `@${v.from.username}` : null, 120), text: clip(v.text, 200), postId: v.media?.id ? String(v.media.id) : null });
        }
      }
      if (platform === 'messenger') for (const ch of e?.changes ?? []) {
        if (ch?.field === 'leadgen' && ch.value?.leadgen_id) {
          out.leads.push({ pageId: String(ch.value.page_id ?? owner), leadgenId: String(ch.value.leadgen_id),
            formId: ch.value.form_id ? String(ch.value.form_id) : undefined, adId: ch.value.ad_id ? String(ch.value.ad_id) : undefined });
        }
      }
    }
  }
  return out;
}

/** Lead Ads field_data → contact fields. */
export function leadFields(fieldData: { name: string; values: string[] }[] = []) {
  const get = (...keys: string[]) => {
    for (const k of keys) { const f = fieldData.find((x) => x.name?.toLowerCase() === k); if (f?.values?.[0]) return String(f.values[0]).trim(); }
    return undefined;
  };
  const first = get('first_name'); const last = get('last_name');
  return {
    name: get('full_name', 'name') ?? ([first, last].filter(Boolean).join(' ') || undefined),
    phone: get('phone_number', 'phone'),
    email: get('email'),
    extra: fieldData.filter((f) => !['full_name', 'name', 'first_name', 'last_name', 'phone_number', 'phone', 'email'].includes(f.name?.toLowerCase()))
      .map((f) => `${f.name}: ${(f.values ?? []).join(', ')}`).join('\n') || undefined,
  };
}

/** Egyptian / international phone → digits for matching (+20 10… ↔ 010…). */
export function phoneKey(p: string | null | undefined): string | null {
  if (!p) return null;
  let d = p.replace(/[^\d]/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0') && d.length === 11) d = '20' + d.slice(1);
  return d.length >= 8 ? d : null;
}

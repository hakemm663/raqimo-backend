import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { dbError } from '../../common/db/db-error';
import { businessToday } from '../../common/time/business-date';
import {
  callbackUrl, decryptToken, encryptToken, graph, GraphError, META_SCOPES, metaConfig, metaReady, readState, signState,
  webhookUrl, WHATSAPP_RATE_CARD,
} from './meta';
import { PostDto, UpdatePostDto } from './social.dto';

/**
 * Linking a business's Meta assets, publishing posts, ad results and usage.
 * Channel rows and tokens are written with the service role only after the
 * signed OAuth state proves an owner/admin of that business started the link.
 */
@Injectable()
export class MetaConnectService {
  private readonly log = new Logger('MetaConnect');
  constructor(private readonly supabase: SupabaseService) {}
  private admin() { return this.supabase.admin(); }

  async status(token: string, b: string) {
    const c = metaConfig();
    const db = this.supabase.forUser(token);
    const [{ data: channels, error }, { data: account }] = await Promise.all([
      db.from('social_channels').select('id, platform, external_id, name, handle, picture_url, status, last_error, ai_mode, ai_instructions, created_at').eq('business_id', b).order('platform'),
      db.from('meta_accounts').select('meta_user_name, scopes, token_expires_at, ad_accounts, connected_at').eq('business_id', b).maybeSingle(),
    ]);
    if (error) throw dbError(error);
    return {
      configured: metaReady(c),
      missing: [
        !c.appId && 'META_APP_ID', !c.appSecret && 'META_APP_SECRET', !c.verifyToken && 'META_VERIFY_TOKEN',
        !c.tokenKey && 'SOCIAL_TOKEN_KEY', !c.apiBase && 'API_PUBLIC_URL',
      ].filter(Boolean),
      aiAgent: !!(c.agentUrl && c.agentKey),
      graphVersion: c.version,
      webhookUrl: c.apiBase ? webhookUrl(c) : null,
      callbackUrl: c.apiBase ? callbackUrl(c) : null,
      permissions: META_SCOPES,
      webhookFields: {
        whatsapp_business_account: ['messages'],
        page: ['messages', 'messaging_postbacks', 'message_deliveries', 'message_reads', 'leadgen'],
        instagram: ['messages', 'messaging_postbacks'],
      },
      account: account ?? null,
      channels: channels ?? [],
    };
  }

  connectUrl(b: string, userId: string) {
    const c = metaConfig();
    if (!metaReady(c)) throw new BadRequestException('Meta is not set up on the server yet. Add the Meta app keys to the backend first.');
    const u = new URL(`https://www.facebook.com/${c.version}/dialog/oauth`);
    u.searchParams.set('client_id', c.appId!);
    u.searchParams.set('redirect_uri', callbackUrl(c));
    u.searchParams.set('state', signState({ b, u: userId }, c.appSecret!));
    u.searchParams.set('response_type', 'code');
    if (c.configId) u.searchParams.set('config_id', c.configId);
    else u.searchParams.set('scope', META_SCOPES.join(','));
    return { url: u.toString() };
  }

  /** OAuth return: exchange the code, store tokens encrypted, register channels, subscribe webhooks. */
  async callback(code: string | undefined, state: string | undefined, error?: string): Promise<string> {
    const c = metaConfig();
    const back = (q: string) => `${c.appPublicUrl || ''}/?meta=${q}`;
    if (error || !code) return back('cancelled');
    if (!metaReady(c)) return back('not_configured');
    const s = readState(String(state), c.appSecret!);
    if (!s) return back('expired');
    // The person who started the link must still be owner/admin of that business.
    const { data: m } = await this.admin().from('business_members').select('role').eq('business_id', s.b).eq('user_id', s.u).maybeSingle();
    const { data: biz } = await this.admin().from('businesses').select('owner_id').eq('id', s.b).maybeSingle();
    if (!(biz?.owner_id === s.u || m?.role === 'owner' || m?.role === 'admin')) return back('forbidden');

    try {
      const short = await graph<any>('oauth/access_token', { query: { client_id: c.appId, client_secret: c.appSecret, redirect_uri: callbackUrl(c), code } });
      const long = await graph<any>('oauth/access_token', { query: { grant_type: 'fb_exchange_token', client_id: c.appId, client_secret: c.appSecret, fb_exchange_token: short.access_token } }).catch(() => short);
      const userToken: string = long.access_token;
      const expiresAt = long.expires_in ? new Date(Date.now() + Number(long.expires_in) * 1000).toISOString() : null;
      const [me, perms, debug] = await Promise.all([
        graph<any>('me', { token: userToken, query: { fields: 'id,name' } }),
        graph<any>('me/permissions', { token: userToken }).catch(() => ({ data: [] })),
        graph<any>('debug_token', { token: `${c.appId}|${c.appSecret}`, query: { input_token: userToken } }).catch(() => ({ data: {} })),
      ]);
      const scopes = (perms.data ?? []).filter((p: any) => p.status === 'granted').map((p: any) => p.permission);
      const ads = await graph<any>('me/adaccounts', { token: userToken, query: { fields: 'id,name,currency,account_status', limit: 25 } }).catch(() => ({ data: [] }));
      const db = this.admin();
      const userTokenEnc = encryptToken(userToken); // fails fast if SOCIAL_TOKEN_KEY is missing/invalid
      const { error: accErr } = await db.from('meta_accounts').upsert({ business_id: s.b, meta_user_id: me.id, meta_user_name: me.name, scopes, token_expires_at: expiresAt, ad_accounts: ads.data ?? [], connected_by: s.u, connected_at: new Date().toISOString() });
      if (accErr) throw new Error(`db:${accErr.code}`);
      const { error: secErr } = await db.from('meta_account_secrets').upsert({ business_id: s.b, user_token_enc: userTokenEnc, updated_at: new Date().toISOString() });
      if (secErr) throw new Error(`db:${secErr.code}`);

      let added = 0; const skipped: string[] = [];
      // Facebook Pages (Messenger) + their Instagram accounts.
      const pages = await graph<any>('me/accounts', { token: userToken, query: { fields: 'id,name,access_token,picture{url},instagram_business_account{id,username,profile_picture_url}', limit: 50 } }).catch(() => ({ data: [] }));
      for (const p of pages.data ?? []) {
        const ok = await this.upsertChannel(s.b, s.u, { platform: 'messenger', external_id: p.id, page_id: p.id, name: p.name, handle: p.name, picture_url: p.picture?.data?.url ?? null }, p.access_token);
        if (ok) added++; else skipped.push(p.name);
        await graph(`${p.id}/subscribed_apps`, { token: p.access_token, method: 'POST', query: { subscribed_fields: 'messages,messaging_postbacks,message_deliveries,message_reads,leadgen' } })
          .catch((e) => this.log.warn(`page subscribe failed: ${e instanceof GraphError ? e.code : e}`));
        const ig = p.instagram_business_account;
        if (ig?.id) {
          const ok2 = await this.upsertChannel(s.b, s.u, { platform: 'instagram', external_id: ig.id, page_id: p.id, name: ig.username ? `@${ig.username}` : p.name, handle: ig.username ? `@${ig.username}` : null, picture_url: ig.profile_picture_url ?? null }, p.access_token);
          if (ok2) added++; else skipped.push(`@${ig.username}`);
        }
      }
      // WhatsApp Business Accounts granted to this app.
      const wabas = new Set<string>();
      for (const g of debug.data?.granular_scopes ?? []) if (String(g.scope).startsWith('whatsapp_business')) for (const id of g.target_ids ?? []) wabas.add(String(id));
      for (const waba of wabas) {
        const phones = await graph<any>(`${waba}/phone_numbers`, { token: userToken, query: { fields: 'id,display_phone_number,verified_name' } }).catch(() => ({ data: [] }));
        for (const ph of phones.data ?? []) {
          const ok = await this.upsertChannel(s.b, s.u, { platform: 'whatsapp', external_id: ph.id, waba_id: waba, name: ph.verified_name || 'WhatsApp', handle: ph.display_phone_number }, userToken, expiresAt);
          if (ok) added++; else skipped.push(ph.display_phone_number);
        }
        await graph(`${waba}/subscribed_apps`, { token: userToken, method: 'POST' }).catch((e) => this.log.warn(`waba subscribe failed: ${e instanceof GraphError ? e.code : e}`));
      }
      return back(`connected&added=${added}${skipped.length ? `&inuse=${skipped.length}` : ''}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // A short reason code so the owner sees what to fix (never a token or secret).
      const reason = e instanceof GraphError ? `meta_${e.code}` : msg.includes('SOCIAL_TOKEN_KEY') ? 'token_key' : msg.startsWith('db:') ? 'db' : 'unknown';
      this.log.error(`meta callback failed: ${e instanceof GraphError ? `code=${e.code}` : msg.slice(0, 120)}`);
      return back(`failed&reason=${reason}`);
    }
  }

  private async upsertChannel(b: string, userId: string, ch: Record<string, unknown>, token: string, expiresAt: string | null = null): Promise<boolean> {
    const db = this.admin();
    const { data: existing } = await db.from('social_channels').select('id, business_id').eq('platform', ch.platform as string).eq('external_id', ch.external_id as string).maybeSingle();
    if (existing && existing.business_id !== b) return false; // already linked to another Raqimo business
    const row = { ...ch, business_id: b, status: 'active', last_error: null, connected_by: userId };
    const { data, error } = existing
      ? await db.from('social_channels').update(row).eq('id', existing.id).select('id').single()
      : await db.from('social_channels').insert(row).select('id').single();
    if (error) { this.log.warn(`channel upsert failed: ${error.code}`); return false; }
    await db.from('social_channel_secrets').upsert({ channel_id: data.id, access_token_enc: encryptToken(token), token_expires_at: expiresAt, updated_at: new Date().toISOString() });
    return true;
  }

  async updateChannel(token: string, b: string, id: string, dto: { aiMode?: string; aiInstructions?: string | null }) {
    const patch: Record<string, unknown> = {};
    if (dto.aiMode !== undefined) patch.ai_mode = dto.aiMode;
    if (dto.aiInstructions !== undefined) patch.ai_instructions = dto.aiInstructions?.trim() || null;
    const { data, error } = await this.supabase.forUser(token).from('social_channels').update(patch).eq('business_id', b).eq('id', id).select('*').maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Channel not found.');
    return data;
  }

  /** Disconnect: owner/admin already authorised by the guard; the RLS read proves the channel is theirs. */
  async disconnectChannel(token: string, b: string, id: string) {
    const { data } = await this.supabase.forUser(token).from('social_channels').select('id').eq('business_id', b).eq('id', id).maybeSingle();
    if (!data) throw new NotFoundException('Channel not found.');
    await this.admin().from('social_channel_secrets').delete().eq('channel_id', id);
    const { error } = await this.admin().from('social_channels').update({ status: 'disconnected' }).eq('id', id);
    if (error) throw dbError(error);
    return { ok: true };
  }

  // ── Publishing ────────────────────────────────────────────────────────────
  async listPosts(token: string, b: string) {
    const { data, error } = await this.supabase.forUser(token).from('social_posts').select('*').eq('business_id', b).order('created_at', { ascending: false }).limit(100);
    if (error) throw dbError(error);
    return data ?? [];
  }

  private async validateTargets(token: string, b: string, ids: string[], mediaUrl?: string | null) {
    if (!ids.length) return;
    const { data } = await this.supabase.forUser(token).from('social_channels').select('id, platform, status').eq('business_id', b).in('id', ids);
    if ((data ?? []).length !== ids.length) throw new BadRequestException('Pick channels connected to this business.');
    if ((data ?? []).some((c: any) => c.platform === 'whatsapp')) throw new BadRequestException('WhatsApp has no feed to publish to. Pick your Facebook Page or Instagram account.');
    if ((data ?? []).some((c: any) => c.platform === 'instagram') && !mediaUrl) throw new BadRequestException('Instagram posts need an image.');
  }

  async createPost(token: string, b: string, dto: PostDto) {
    await this.validateTargets(token, b, dto.channelIds ?? [], dto.mediaUrl);
    const status = dto.scheduledAt ? 'scheduled' : 'draft';
    const { data, error } = await this.supabase.forUser(token).from('social_posts').insert({
      business_id: b, caption: dto.caption?.trim() || null, media_url: dto.mediaUrl || null, link_url: dto.linkUrl || null,
      channel_ids: dto.channelIds ?? [], scheduled_at: dto.scheduledAt ?? null, status,
    }).select('*').single();
    if (error) throw dbError(error);
    return data;
  }

  async updatePost(token: string, b: string, id: string, dto: UpdatePostDto) {
    const db = this.supabase.forUser(token);
    const { data: cur } = await db.from('social_posts').select('*').eq('business_id', b).eq('id', id).maybeSingle();
    if (!cur) throw new NotFoundException('Post not found.');
    if (!['draft', 'scheduled', 'failed'].includes(cur.status)) throw new BadRequestException('This post was already published.');
    await this.validateTargets(token, b, dto.channelIds ?? cur.channel_ids, dto.mediaUrl ?? cur.media_url);
    const patch: Record<string, unknown> = {};
    if (dto.caption !== undefined) patch.caption = dto.caption?.trim() || null;
    if (dto.mediaUrl !== undefined) patch.media_url = dto.mediaUrl || null;
    if (dto.linkUrl !== undefined) patch.link_url = dto.linkUrl || null;
    if (dto.channelIds !== undefined) patch.channel_ids = dto.channelIds;
    if (dto.scheduledAt !== undefined) { patch.scheduled_at = dto.scheduledAt; patch.status = dto.scheduledAt ? 'scheduled' : 'draft'; }
    const { data, error } = await db.from('social_posts').update(patch).eq('id', id).select('*').single();
    if (error) throw dbError(error);
    return data;
  }

  async removePost(token: string, b: string, id: string) {
    const { error } = await this.supabase.forUser(token).from('social_posts').delete().eq('business_id', b).eq('id', id).in('status', ['draft', 'scheduled', 'failed']);
    if (error) throw dbError(error);
    return { ok: true };
  }

  /** Publish now (person) — reads the post through RLS first. */
  async publishNow(token: string, b: string, id: string) {
    const { data } = await this.supabase.forUser(token).from('social_posts').select('id, status, channel_ids').eq('business_id', b).eq('id', id).maybeSingle();
    if (!data) throw new NotFoundException('Post not found.');
    if (!data.channel_ids?.length) throw new BadRequestException('Pick at least one Page or Instagram account.');
    if (data.status === 'published' || data.status === 'publishing') throw new BadRequestException('Already published.');
    return this.publish(id);
  }

  /** Scheduled job: publish every post whose time has come. */
  async publishDue(limit = 20) {
    const { data } = await this.admin().from('social_posts').select('id').eq('status', 'scheduled').lte('scheduled_at', new Date().toISOString()).limit(limit);
    let n = 0;
    for (const p of data ?? []) { await this.publish(p.id).catch((e) => this.log.error(`publish ${p.id}: ${e}`)); n++; }
    return n;
  }

  private async publish(id: string) {
    const db = this.admin();
    const { data: claimed } = await db.from('social_posts').update({ status: 'publishing' }).eq('id', id).in('status', ['draft', 'scheduled', 'failed']).select('*').maybeSingle();
    if (!claimed) throw new BadRequestException('This post is already being published.');
    const results: any[] = [];
    for (const chId of claimed.channel_ids as string[]) {
      const { data: ch } = await db.from('social_channels').select('*').eq('id', chId).eq('business_id', claimed.business_id).maybeSingle();
      if (!ch || ch.status !== 'active') { results.push({ channelId: chId, status: 'failed', error: 'Channel disconnected' }); continue; }
      try {
        const { data: sec } = await db.from('social_channel_secrets').select('access_token_enc').eq('channel_id', chId).single();
        const token = decryptToken(sec!.access_token_enc);
        let externalId: string; let url: string | null = null;
        if (ch.platform === 'messenger') {
          const r = claimed.media_url
            ? await graph<any>(`${ch.page_id}/photos`, { token, method: 'POST', body: { url: claimed.media_url, caption: [claimed.caption, claimed.link_url].filter(Boolean).join('\n\n') } })
            : await graph<any>(`${ch.page_id}/feed`, { token, method: 'POST', body: { message: claimed.caption ?? '', ...(claimed.link_url ? { link: claimed.link_url } : {}) } });
          externalId = r.post_id ?? r.id; url = externalId ? `https://www.facebook.com/${externalId}` : null;
        } else if (ch.platform === 'instagram') {
          const container = await graph<any>(`${ch.external_id}/media`, { token, method: 'POST', body: { image_url: claimed.media_url, caption: [claimed.caption, claimed.link_url].filter(Boolean).join('\n\n') } });
          const r = await graph<any>(`${ch.external_id}/media_publish`, { token, method: 'POST', body: { creation_id: container.id } });
          externalId = r.id;
          const pl = await graph<any>(r.id, { token, query: { fields: 'permalink' } }).catch(() => null);
          url = pl?.permalink ?? null;
        } else throw new Error('WhatsApp has no feed');
        results.push({ channelId: chId, platform: ch.platform, status: 'published', externalId, url });
      } catch (e) {
        results.push({ channelId: chId, platform: ch.platform, status: 'failed', error: e instanceof Error ? e.message.slice(0, 300) : 'failed' });
      }
    }
    const okN = results.filter((r) => r.status === 'published').length;
    const status = okN === results.length ? 'published' : okN ? 'partly_failed' : 'failed';
    const { data } = await db.from('social_posts').update({ results, status, published_at: okN ? new Date().toISOString() : null }).eq('id', id).select('*').single();
    return data;
  }

  // ── Ads (Marketing API) + Raqimo attribution ─────────────────────────────
  async adsInsights(token: string, b: string, days = 30) {
    const { data: acc } = await this.supabase.forUser(token).from('meta_accounts').select('ad_accounts, scopes').eq('business_id', b).maybeSingle();
    const from = new Date(Date.now() - days * 86400_000).toISOString();
    const db = this.supabase.forUser(token);
    const [{ data: leads }, { data: won }] = await Promise.all([
      db.from('customers').select('source, converted_at').eq('business_id', b).in('source', ['facebook_ads', 'instagram_ads', 'facebook', 'instagram', 'whatsapp']).gte('created_at', from),
      db.from('deals').select('value, source').eq('business_id', b).eq('stage', 'won').gte('won_at', from),
    ]);
    const attribution = ['facebook_ads', 'instagram_ads', 'facebook', 'instagram', 'whatsapp'].map((src) => ({
      source: src,
      leads: (leads ?? []).filter((l: any) => l.source === src).length,
      qualified: (leads ?? []).filter((l: any) => l.source === src && l.converted_at).length,
      wonValue: (won ?? []).filter((d: any) => d.source === src).reduce((a: number, d: any) => a + Number(d.value), 0),
    }));
    if (!acc) return { connected: false, campaigns: [], attribution, asOf: businessToday() };
    if (!(acc.scopes ?? []).includes('ads_read')) return { connected: true, adsPermission: false, campaigns: [], attribution, asOf: businessToday() };
    const { data: sec } = await this.admin().from('meta_account_secrets').select('user_token_enc').eq('business_id', b).maybeSingle();
    if (!sec) return { connected: false, campaigns: [], attribution, asOf: businessToday() };
    const userToken = decryptToken(sec.user_token_enc);
    const campaigns: any[] = [];
    for (const a of (acc.ad_accounts ?? []).slice(0, 5)) {
      const r = await graph<any>(`${a.id}/insights`, { token: userToken, query: {
        level: 'campaign', date_preset: days <= 7 ? 'last_7d' : days <= 30 ? 'last_30d' : 'last_90d', limit: 50,
        fields: 'campaign_id,campaign_name,spend,impressions,reach,clicks,ctr,actions,account_currency',
      } }).catch((e) => ({ data: [], error: e instanceof GraphError ? e.message : 'error' }));
      for (const row of r.data ?? []) {
        const act = (k: string[]) => (row.actions ?? []).filter((x: any) => k.includes(x.action_type)).reduce((s: number, x: any) => s + Number(x.value), 0);
        const leadsN = act(['lead', 'onsite_conversion.lead_grouped', 'leadgen_grouped']);
        const msgs = act(['onsite_conversion.messaging_conversation_started_7d']);
        const spend = Number(row.spend ?? 0);
        campaigns.push({ account: a.name, currency: row.account_currency ?? a.currency, id: row.campaign_id, name: row.campaign_name, spend,
          impressions: Number(row.impressions ?? 0), reach: Number(row.reach ?? 0), clicks: Number(row.clicks ?? 0), ctr: Number(row.ctr ?? 0),
          leads: leadsN, conversations: msgs, costPerLead: leadsN ? Number((spend / leadsN).toFixed(2)) : null });
      }
    }
    return { connected: true, adsPermission: true, campaigns, attribution, asOf: businessToday() };
  }

  // ── Usage & pricing ──────────────────────────────────────────────────────
  async usage(token: string, b: string, month?: string) {
    const today = businessToday();
    const m = /^\d{4}-\d{2}$/.test(month ?? '') ? month! : today.slice(0, 7);
    const from = `${m}-01`;
    const d = new Date(`${from}T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0);
    const to = d.toISOString().slice(0, 10);
    const { data, error } = await this.supabase.forUser(token).rpc('usage_summary', { p_business_id: b, p_from: from, p_to: to });
    if (error) throw dbError(error);
    const c = metaConfig();
    return {
      month: m, summary: data,
      rateCard: WHATSAPP_RATE_CARD,
      ai: { provider: 'Groq', model: (process.env.AGENT_MODEL || 'llama-3.3-70b-versatile'), usdPerMInput: c.aiInPerM, usdPerMOutput: c.aiOutPerM,
        source: 'https://groq.com/pricing' },
      freeFor: ['Messenger messages', 'Instagram messages', 'Facebook & Instagram publishing', 'Lead Ads leads'],
    };
  }
}

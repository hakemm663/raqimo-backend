import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { dbError } from '../../common/db/db-error';
import { addDays, businessToday } from '../../common/time/business-date';
import {
  PAGE_FIELDS,
  callbackUrl, decryptToken, encryptToken, graph, GraphError, META_SCOPES, metaConfig, metaReady, readState, signState,
  webhookUrl, WHATSAPP_RATE_CARD,
} from './meta';
import { CreatePostDto, EmbeddedSignupDto, UpdatePostDto } from './social.dto';
import { randomInt } from 'node:crypto';

/**
 * Linking a business's Meta assets, publishing posts, ad results and usage.
 * Channel rows and tokens are written with the service role only after the
 * signed OAuth state proves an owner/admin of that business started the link.
 */
const RECONNECT_REASONS = new Set(['token_expired', 'permission_missing', 'account_locked', 'number_not_registered']);

@Injectable()
export class MetaConnectService {
  private readonly log = new Logger('MetaConnect');
  constructor(private readonly supabase: SupabaseService) {}
  private admin() { return this.supabase.admin(); }

  async status(token: string, b: string) {
    const c = metaConfig();
    const db = this.supabase.forUser(token);
    const [{ data: channels, error }, { data: account }] = await Promise.all([
      db.from('social_channels').select('id, platform, external_id, name, handle, picture_url, status, last_error, last_error_code, last_checked_at, webhook_subscribed, ai_mode, ai_instructions, created_at').eq('business_id', b).order('platform'),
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
      // Public values for the web's JS SDK (FB.login with this config → POST /social/whatsapp/embedded-signup).
      embeddedSignup: { available: metaReady(c) && !!c.waConfigId, appId: c.appId ?? null, configId: c.waConfigId ?? null, graphVersion: c.version },
      account: account ?? null,
      channels: (channels ?? []).map((ch: any) => ({
        ...ch, needs_reconnect: ch.status === 'error' && RECONNECT_REASONS.has(ch.last_error_code),
      })),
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
    // Land on the Channels page (it shows the result toast), never the marketing site.
    const back = (q: string) => `${c.appPublicUrl || ''}/app/social-channels?meta=${q}`;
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
        const pageCh = await this.upsertChannel(s.b, s.u, { platform: 'messenger', external_id: p.id, page_id: p.id, name: p.name, handle: p.name, picture_url: p.picture?.data?.url ?? null }, p.access_token);
        if (pageCh) added++; else skipped.push(p.name);
        const subscribed = await this.subscribe(`${p.id}/subscribed_apps`, p.access_token, { subscribed_fields: [...PAGE_FIELDS, 'feed'].join(',') })
          || await this.subscribe(`${p.id}/subscribed_apps`, p.access_token, { subscribed_fields: PAGE_FIELDS.join(',') });
        const ig = p.instagram_business_account;
        let igCh: string | null = null;
        if (ig?.id) {
          igCh = await this.upsertChannel(s.b, s.u, { platform: 'instagram', external_id: ig.id, page_id: p.id, name: ig.username ? `@${ig.username}` : p.name, handle: ig.username ? `@${ig.username}` : null, picture_url: ig.profile_picture_url ?? null }, p.access_token);
          if (igCh) added++; else skipped.push(`@${ig.username}`);
        }
        await this.markSubscribed([pageCh, igCh], subscribed);
      }
      // WhatsApp Business Accounts granted to this app.
      const wabas = new Set<string>();
      for (const g of debug.data?.granular_scopes ?? []) if (String(g.scope).startsWith('whatsapp_business')) for (const id of g.target_ids ?? []) wabas.add(String(id));
      // A Business Login token granted "all assets" carries no target ids: list the
      // business's own and client WhatsApp accounts instead (best effort).
      if (!wabas.size && scopes.includes('whatsapp_business_management')) {
        const bizIds = new Set<string>();
        const mine = await graph<any>('me/businesses', { token: userToken, query: { fields: 'id', limit: 25 } }).catch(() => ({ data: [] }));
        for (const b of mine.data ?? []) bizIds.add(String(b.id));
        for (const g of debug.data?.granular_scopes ?? []) if (g.scope === 'business_management') for (const id of g.target_ids ?? []) bizIds.add(String(id));
        for (const biz of bizIds) for (const edge of ['owned_whatsapp_business_accounts', 'client_whatsapp_business_accounts']) {
          const r = await graph<any>(`${biz}/${edge}`, { token: userToken, query: { fields: 'id', limit: 25 } }).catch(() => ({ data: [] }));
          for (const w of r.data ?? []) wabas.add(String(w.id));
        }
      }
      for (const waba of wabas) {
        const phones = await graph<any>(`${waba}/phone_numbers`, { token: userToken, query: { fields: 'id,display_phone_number,verified_name' } }).catch(() => ({ data: [] }));
        const ids: (string | null)[] = [];
        for (const ph of phones.data ?? []) {
          const id = await this.upsertChannel(s.b, s.u, { platform: 'whatsapp', external_id: ph.id, waba_id: waba, name: ph.verified_name || 'WhatsApp', handle: ph.display_phone_number }, userToken, expiresAt);
          if (id) added++; else skipped.push(ph.display_phone_number);
          ids.push(id);
        }
        await this.markSubscribed(ids, await this.subscribe(`${waba}/subscribed_apps`, userToken));
      }
      return back(`connected&added=${added}${skipped.length ? `&inuse=${skipped.length}` : ''}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // A short reason code so the owner sees what to fix (never a token or secret).
      const reason = e instanceof GraphError ? `meta_${e.code}` : msg.includes('SOCIAL_TOKEN_KEY') ? 'token_key' : msg.startsWith('db:') ? 'db' : 'unknown';
      this.log.error(`meta callback failed: ${e instanceof GraphError ? `code=${e.code}` : msg.slice(0, 120)}`);
      // reason = legacy code (meta_<n>); why = stable slug (see API_CONTRACT.md).
      return back(`failed&reason=${reason}&why=${e instanceof GraphError ? e.reason : reason}`);
    }
  }

  /** Creates or re-activates a channel and stores its token encrypted. Returns its id, or null if another business owns it. */
  private async upsertChannel(b: string, userId: string, ch: Record<string, unknown>, token: string, expiresAt: string | null = null, extraSecrets: Record<string, string> = {}): Promise<string | null> {
    const db = this.admin();
    const { data: existing } = await db.from('social_channels').select('id, business_id').eq('platform', ch.platform as string).eq('external_id', ch.external_id as string).maybeSingle();
    if (existing && existing.business_id !== b) return null; // already linked to another Raqimo business
    const row = { ...ch, business_id: b, status: 'active', last_error: null, last_error_code: null, expiry_warned_at: null, last_checked_at: new Date().toISOString(), connected_by: userId };
    const { data, error } = existing
      ? await db.from('social_channels').update(row).eq('id', existing.id).select('id').single()
      : await db.from('social_channels').insert(row).select('id').single();
    if (error) { this.log.warn(`channel upsert failed: ${error.code}`); return null; }
    await db.from('social_channel_secrets').upsert({ channel_id: data.id, access_token_enc: encryptToken(token), token_expires_at: expiresAt, updated_at: new Date().toISOString(), ...extraSecrets });
    return data.id as string;
  }

  /** Subscribes the app to an object's webhooks; false (logged, never thrown) when Meta refuses. */
  private async subscribe(path: string, token: string, query?: Record<string, string>): Promise<boolean> {
    try { await graph(path, { token, method: 'POST', query }); return true; } catch (e) {
      this.log.warn(`webhook subscribe failed: ${e instanceof GraphError ? e.code : 'network'}`);
      return false;
    }
  }
  private async markSubscribed(ids: (string | null)[], ok: boolean) {
    const list = ids.filter((x): x is string => !!x);
    if (list.length) await this.admin().from('social_channels').update({ webhook_subscribed: ok }).in('id', list);
  }

  /**
   * WhatsApp Embedded Signup (JS SDK). The web runs FB.login with `embeddedSignup.configId`,
   * receives a code plus the WABA and phone-number ids from the WA_EMBEDDED_SIGNUP message,
   * and posts them here. We exchange the code for the business token (it does not expire),
   * check the number belongs to that WABA, subscribe the WABA to our webhooks and register
   * the number for Cloud API with a two-step PIN (kept encrypted with the token).
   * Owner/admin only (guard). Writes use the service role: users can't write channel tokens.
   */
  async embeddedSignup(b: string, userId: string, dto: EmbeddedSignupDto) {
    const c = metaConfig();
    if (!metaReady(c) || !c.waConfigId) throw new BadRequestException({ error: 'meta_not_configured', message: 'WhatsApp signup is not set up on the server yet.' });
    const fail = (e: unknown): never => {
      if (e instanceof GraphError) throw new BadRequestException({ error: e.reason, message: e.message });
      throw e;
    };
    // A JS-SDK code must be exchanged with the redirect_uri Meta bound it to, which differs by
    // SDK path (none, empty, or the page that opened the popup). Meta rejects a mismatch with
    // #100/36008 before spending the code, so try each in turn.
    const given = dto.redirectUri;
    const redirects: (string | undefined)[] = [...new Set([given, given?.split('#')[0]].filter((r): r is string => !!r)), undefined, ''];
    let tok: any = null;
    for (const [i, redirect_uri] of redirects.entries()) {
      try { tok = await graph<any>('oauth/access_token', { query: { client_id: c.appId, client_secret: c.appSecret, code: dto.code, redirect_uri } }); break; }
      catch (e) {
        // 36008 = redirect_uri mismatch, 191 = that URL's domain isn't on the app: try the next form.
        const retry = e instanceof GraphError && ((e.code === 100 && e.subcode === 36008) || e.code === 191);
        if (!retry || i === redirects.length - 1) fail(e);
      }
    }
    const token: string = tok.access_token;
    // The popup's session message can be missing (blocked, or a WABA-only finish):
    // fall back to the WABAs this token was granted, then to their numbers.
    let wabaIds = dto.wabaId ? [dto.wabaId] : [];
    if (!wabaIds.length) {
      const dbg = await graph<any>('debug_token', { token: `${c.appId}|${c.appSecret}`, query: { input_token: token } }).catch(fail);
      const scopes: any[] = dbg?.data?.granular_scopes ?? [];
      wabaIds = [...new Set(scopes.filter((g) => /^whatsapp_business_(management|messaging)$/.test(g.scope)).flatMap((g) => (g.target_ids ?? []).map(String)))];
      // "Continue with previous settings" can reuse a grant with no WhatsApp asset ids:
      // look through the person's business portfolios for their WhatsApp accounts.
      if (!wabaIds.length) {
        const biz = new Set<string>(scopes.filter((g) => g.scope === 'business_management').flatMap((g) => (g.target_ids ?? []).map(String)));
        const mine = await graph<any>('me/businesses', { token, query: { fields: 'id', limit: 25 } }).catch(() => ({ data: [] }));
        for (const b of mine.data ?? []) biz.add(String(b.id));
        const found = new Set<string>();
        for (const id of biz) for (const edge of ['owned_whatsapp_business_accounts', 'client_whatsapp_business_accounts']) {
          const r = await graph<any>(`${id}/${edge}`, { token, query: { fields: 'id', limit: 25 } }).catch(() => ({ data: [] }));
          for (const w of r.data ?? []) found.add(String(w.id));
        }
        wabaIds = [...found];
        this.log.log(`embeddedSignup: no WABA in grant; scopes=${scopes.map((g) => g.scope).join(',')} businesses=${biz.size} wabas=${wabaIds.length}`);
      }
    }
    const fields = 'id,display_phone_number,verified_name,code_verification_status,status';
    let phone: any = null; let wabaId = '';
    for (const w of wabaIds) {
      const nums: any[] = (await graph<any>(`${w}/phone_numbers`, { token, query: { fields, limit: 100 } }).catch(fail)).data ?? [];
      const pick = dto.phoneNumberId ? nums.find((p) => String(p.id) === dto.phoneNumberId)
        : nums.find((p) => String(p.status ?? '').toUpperCase() === 'CONNECTED') ?? nums[0];
      if (pick) { phone = pick; wabaId = w; break; }
    }
    if (!phone) {
      throw new BadRequestException(dto.phoneNumberId
        ? { error: 'number_not_in_account', message: 'That number is not in the WhatsApp Business Account you picked.' }
        : { error: 'no_number', message: 'Meta did not share a WhatsApp number. Click Connect WhatsApp again, choose "Edit settings" (not "Continue") in Meta\'s window, then select your WhatsApp Business Account and phone number.' });
    }
    const phoneNumberId = String(phone.id);
    const pin = dto.pin ?? String(randomInt(0, 1_000_000)).padStart(6, '0');
    const id = await this.upsertChannel(b, userId, {
      platform: 'whatsapp', external_id: phoneNumberId, waba_id: wabaId, name: phone.verified_name || 'WhatsApp', handle: phone.display_phone_number ?? null,
    }, token, null, { pin_enc: encryptToken(pin) });
    if (!id) throw new BadRequestException({ error: 'channel_in_use', message: 'This number is already connected to another Raqimo business.' });
    const subscribed = await this.subscribe(`${wabaId}/subscribed_apps`, token);
    await this.markSubscribed([id], subscribed);
    // Already live on the Cloud API (e.g. Meta's test number): nothing to register.
    if (String(phone.status ?? '').toUpperCase() === 'CONNECTED') {
      return { channelId: id, platform: 'whatsapp', name: phone.verified_name || 'WhatsApp', handle: phone.display_phone_number ?? null, webhookSubscribed: subscribed };
    }
    try {
      await graph(`${phoneNumberId}/register`, { token, method: 'POST', body: { messaging_product: 'whatsapp', pin } });
    } catch (e) {
      const g = e instanceof GraphError ? e : null;
      await this.admin().rpc('social_channel_health', {
        p_channel: id, p_ok: false, p_code: g?.reason ?? 'number_not_registered',
        p_message: g?.message ?? 'WhatsApp could not register this number.',
      });
      throw new BadRequestException({ error: g?.reason === 'meta_error' || !g ? 'number_not_registered' : g.reason,
        message: dto.pin ? (g?.message ?? 'WhatsApp could not register this number.') : 'WhatsApp could not register this number. If it already has a two-step verification PIN, send it as `pin`.' });
    }
    return { channelId: id, platform: 'whatsapp', name: phone.verified_name || 'WhatsApp', handle: phone.display_phone_number ?? null, webhookSubscribed: subscribed };
  }

  /**
   * Daily probe of every connected channel with one cheap Graph read under its own token.
   * Healthy → active; an auth/permission error → error + one notice to owners/admins.
   * Network or rate-limit failures don't change anything (try again tomorrow).
   */
  async checkChannels(limit = 300) {
    const db = this.admin();
    const { data: chans } = await db.from('social_channels').select('id, platform, external_id, page_id').in('status', ['active', 'error'])
      .order('last_checked_at', { ascending: true, nullsFirst: true }).limit(limit);
    let checked = 0; let broken = 0;
    for (const ch of chans ?? []) {
      const { data: sec } = await db.from('social_channel_secrets').select('access_token_enc').eq('channel_id', ch.id).maybeSingle();
      if (!sec?.access_token_enc) continue;
      let token: string;
      try { token = decryptToken(sec.access_token_enc); } catch { continue; }
      try {
        await graph(ch.platform === 'instagram' ? ch.external_id : ch.platform === 'whatsapp' ? ch.external_id : (ch.page_id ?? ch.external_id), { token, query: { fields: 'id' } });
        await db.rpc('social_channel_health', { p_channel: ch.id, p_ok: true });
      } catch (e) {
        if (!(e instanceof GraphError) || !e.needsReconnect) continue;
        await db.rpc('social_channel_health', { p_channel: ch.id, p_ok: false, p_code: e.reason, p_message: e.message });
        broken++;
      }
      checked++;
    }
    const { data: warned } = await db.rpc('social_token_expiry_sweep');
    return { checked, broken, expiryWarnings: Number(warned ?? 0) };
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

  /**
   * Draft, schedule or publish a post. Publishing goes out to the chosen Facebook Page / Instagram
   * account at once (Graph API: POST /{page-id}/feed|photos, POST /{ig-user-id}/media + /media_publish —
   * developers.facebook.com/docs/pages-api/posts, developers.facebook.com/docs/instagram-platform/content-publishing).
   * Publish = owner/admin only. When the AI is the actor (agent tool), publish additionally needs the
   * business's ai_autonomy = 'auto', read fresh from the database — never from the request.
   */
  async createPost(token: string, b: string, dto: CreatePostDto, ctx: { role?: string; actor?: 'user' | 'ai' } = {}) {
    const mode = dto.mode ?? (dto.scheduledAt ? 'schedule' : 'draft');
    const channels = dto.channelIds ?? [];
    if (mode !== 'draft' && !dto.caption?.trim() && !dto.mediaUrl) throw new BadRequestException('Write a caption or add an image.');
    if (mode !== 'draft' && !channels.length) throw new BadRequestException('Pick at least one Page or Instagram account.');
    if (mode === 'schedule') {
      const at = Date.parse(dto.scheduledAt ?? '');
      if (!Number.isFinite(at)) throw new BadRequestException('Pick when the post should go out (scheduledAt).');
      if (at < Date.now() + 60_000) throw new BadRequestException('The scheduled time must be at least a minute from now.');
    }
    if (mode !== 'draft') {
      // A scheduled post is published by the jobs runner without anyone looking again, so it is a publish too.
      if (ctx.role !== 'owner' && ctx.role !== 'admin') {
        throw new ForbiddenException({ error: 'publish_requires_admin', message: 'Only the owner or an admin can publish or schedule. Save it as a draft for approval.' });
      }
      if (ctx.actor === 'ai') {
        const { data: prof } = await this.supabase.forUser(token).from('business_profiles').select('ai_autonomy').eq('business_id', b).maybeSingle();
        if (prof?.ai_autonomy !== 'auto') {
          throw new ForbiddenException({ error: 'ai_autonomy_requires_approval', message: 'Raqimo AI may not publish on its own. Approve the draft to publish it.' });
        }
      }
    }
    await this.validateTargets(token, b, channels, dto.mediaUrl);
    const { data, error } = await this.supabase.forUser(token).from('social_posts').insert({
      business_id: b, caption: dto.caption?.trim() || null, media_url: dto.mediaUrl || null, link_url: dto.linkUrl || null,
      channel_ids: channels, scheduled_at: mode === 'schedule' ? dto.scheduledAt : null, status: mode === 'schedule' ? 'scheduled' : 'draft',
      source: ctx.actor === 'ai' ? 'ai' : 'manual',
    }).select('*').single();
    if (error) throw dbError(error);
    if (mode !== 'publish') return data;
    return this.publish(data.id);
  }

  async updatePost(token: string, b: string, id: string, dto: UpdatePostDto, ctx: { role?: string } = {}) {
    if (dto.scheduledAt && ctx.role !== undefined && ctx.role !== 'owner' && ctx.role !== 'admin') {
      throw new ForbiddenException({ error: 'publish_requires_admin', message: 'Only the owner or an admin can schedule a post.' });
    }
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
    // S1: an owner/admin scheduled this post; anyone else editing it un-schedules it (back to draft) so
    // their change never goes live without an owner/admin re-scheduling it. DB trigger 20261222001000 backs this.
    const manager = ctx.role === undefined || ctx.role === 'owner' || ctx.role === 'admin';
    if (!manager && cur.status === 'scheduled') { patch.status = 'draft'; patch.scheduled_at = null; }
    const { data, error } = await db.from('social_posts').update(patch).eq('business_id', b).eq('id', id).select('*').single();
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
  /** Leads → deals → revenue by source / campaign / ad, computed in Postgres (marketing_attribution). */
  async attribution(token: string, b: string, q: { from?: string; to?: string; group?: string }) {
    const to = q.to ?? businessToday();
    const from = q.from ?? addDays(to, -29);
    const { data, error } = await this.supabase.forUser(token).rpc('marketing_attribution', {
      p_business_id: b, p_from: from, p_to: to, p_group: q.group ?? 'source' });
    if (error) throw dbError(error);
    return data;
  }

  async adsInsights(token: string, b: string, days = 30) {
    const { data: acc } = await this.supabase.forUser(token).from('meta_accounts').select('ad_accounts, scopes').eq('business_id', b).maybeSingle();
    const today = businessToday();
    const report: any = await this.attribution(token, b, { from: addDays(today, -(days - 1)), to: today, group: 'source' });
    const attribution = (report?.rows ?? []).map((r: any) => ({ source: r.key, leads: r.leads, qualified: r.qualified, wonValue: r.wonValue, revenue: r.revenue }));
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

  /**
   * Daily job: last 3 days of spend per campaign (Meta revises recent days) into ad_campaigns /
   * ad_campaign_insights, so CPL and ROAS are computed in Postgres. Needs ads_read; failures skip the account.
   */
  async syncAdSpend(limit = 200) {
    const db = this.admin();
    const { data: accs } = await db.from('meta_accounts').select('business_id, ad_accounts, scopes').contains('scopes', ['ads_read']).limit(limit);
    const since = addDays(businessToday(), -2);
    const until = businessToday();
    let accounts = 0; let rows = 0;
    for (const acc of accs ?? []) {
      const { data: sec } = await db.from('meta_account_secrets').select('user_token_enc').eq('business_id', acc.business_id).maybeSingle();
      if (!sec?.user_token_enc) continue;
      let userToken: string;
      try { userToken = decryptToken(sec.user_token_enc); } catch { continue; }
      for (const a of (acc.ad_accounts ?? []).slice(0, 5)) {
        let r: any;
        try {
          r = await graph<any>(`${a.id}/insights`, { token: userToken, query: {
            level: 'campaign', time_increment: 1, time_range: JSON.stringify({ since, until }), limit: 500,
            fields: 'campaign_id,campaign_name,objective,spend,impressions,clicks,actions,account_currency' } });
        } catch { continue; }
        accounts++;
        for (const row of r?.data ?? []) {
          if (!row.campaign_id || !row.date_start) continue;
          const camp = await db.from('ad_campaigns').upsert({
            business_id: acc.business_id, ad_account_id: String(a.id), external_id: String(row.campaign_id), name: row.campaign_name ?? null,
            objective: row.objective ?? null, currency: row.account_currency ?? a.currency ?? null, last_synced_at: new Date().toISOString(),
          }, { onConflict: 'business_id,external_id' }).select('id').single();
          if (camp.error) { this.log.warn(`ad campaign sync failed: ${camp.error.code}`); continue; }
          const act = (k: string[]) => (row.actions ?? []).filter((x: any) => k.includes(x.action_type)).reduce((t: number, x: any) => t + Number(x.value), 0);
          const ins = await db.from('ad_campaign_insights').upsert({
            campaign_id: camp.data.id, business_id: acc.business_id, date: row.date_start,
            spend: Number(row.spend ?? 0), impressions: Number(row.impressions ?? 0), clicks: Number(row.clicks ?? 0),
            leads: act(['lead', 'onsite_conversion.lead_grouped', 'leadgen_grouped']),
            conversations: act(['onsite_conversion.messaging_conversation_started_7d']),
          }, { onConflict: 'campaign_id,date' });
          if (!ins.error) rows++;
        }
      }
    }
    return { accounts, rows };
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
      ai: { provider: 'Groq', model: (process.env.AGENT_MODEL || 'openai/gpt-oss-120b'), usdPerMInput: c.aiInPerM, usdPerMOutput: c.aiOutPerM,
        source: 'https://groq.com/pricing' },
      freeFor: ['Messenger messages', 'Instagram messages', 'Facebook & Instagram publishing', 'Lead Ads leads'],
    };
  }
}

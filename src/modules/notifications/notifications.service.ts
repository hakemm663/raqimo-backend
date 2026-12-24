import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { FcmHttpClient } from './fcm-http';
import { SupabaseService } from '../../supabase/supabase.service';
import { loadEnv } from '../../config/env';
import { dbError } from '../../common/db/db-error';
import { myBusinesses } from '../businesses/business-read';
import { Bilingual, catalog, sanitizeBilingual } from './notification-catalog';
import { withTarget } from './notification-target';
import { GROUP_LABELS, NOTIFICATION_GROUPS, NotificationPreferences, readPreferences, shouldPush } from './notification-preferences';

/**
 * FCM data payload for an invoice-related notification. Always carries `type`
 * and (when known) `invoice_id` per the client contract, plus `invoice_number`
 * for display. Keys with no value are omitted (FCM data must be string→string).
 */
function invoiceData(type: string, invoiceNumber?: string | null, invoiceId?: string | null): Record<string, string> {
  const data: Record<string, string> = { type };
  if (invoiceId) data.invoice_id = invoiceId;
  if (invoiceNumber) data.invoice_number = invoiceNumber;
  return data;
}

/**
 * Normalise a service-account private key pasted into an env var. Handles the
 * two common Vercel/CLI mistakes that silently break FCM:
 *   1. The JSON field's escaped newlines (`\n`) stored verbatim — converted to
 *      real line breaks (no-op when the key is already multi-line).
 *   2. Surrounding single/double quotes kept from the JSON value — stripped.
 */
function normalizePrivateKey(raw: string): string {
  let k = raw.trim();
  if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) {
    k = k.slice(1, -1);
  }
  return k.replace(/\\n/g, '\n');
}

/**
 * Firebase Cloud Messaging — mobile (Android/iOS) and web push.
 *
 * Tokens live in `device_tokens` (many per user, one row per device, web
 * included), so a notification reaches every device a user is signed in on.
 * `profiles.fcm_token` is kept in sync for backward compatibility.
 *
 * Every push is also persisted to the `notifications` feed table, so a message
 * that arrives while the app is closed is never lost — the user sees it in
 * their in-app inbox. Sending needs to read tokens across users, which is why
 * this service (like audit logging) uses admin(); it never reads business data.
 *
 * Self-disables gracefully when FIREBASE_* env is absent so the server boots
 * without FCM configured.
 */
@Injectable()
export class NotificationsService implements OnModuleInit {
  private readonly logger = new Logger(NotificationsService.name);
  private ready = false;
  private fcm?: FcmHttpClient;

  constructor(private readonly supabase: SupabaseService) {}

  onModuleInit() {
    const env = loadEnv();
    // Name the exact missing var(s) so a misconfigured deploy is actionable
    // from the logs alone (the old generic warning hid which one was absent).
    const missing = [
      !env.FIREBASE_PROJECT_ID && 'FIREBASE_PROJECT_ID',
      !env.FIREBASE_CLIENT_EMAIL && 'FIREBASE_CLIENT_EMAIL',
      !env.FIREBASE_PRIVATE_KEY && 'FIREBASE_PRIVATE_KEY',
    ].filter(Boolean);
    if (missing.length) {
      this.logger.warn(`FCM disabled — missing env: ${missing.join(', ')}.`);
      return;
    }

    const privateKey = normalizePrivateKey(env.FIREBASE_PRIVATE_KEY!);
    if (!privateKey.includes('BEGIN PRIVATE KEY')) {
      // Heuristic WARNING only — never pre-disable a key the SDK might still
      // accept (createPrivateKey() below is the real validator and throws if it's bad).
      this.logger.warn(
        'FIREBASE_PRIVATE_KEY does not look like a PEM key; attempting init anyway.',
      );
    }

    try {
      this.fcm = new FcmHttpClient({
        projectId: env.FIREBASE_PROJECT_ID!,
        clientEmail: env.FIREBASE_CLIENT_EMAIL!,
        privateKey,
      });
      this.ready = true;
      this.logger.log(`FCM ready (project: ${env.FIREBASE_PROJECT_ID})`);
    } catch (err) {
      // e.g. a malformed key that still looked PEM-ish. Stay disabled (the feed
      // still persists) but log the real reason instead of failing every send.
      this.logger.error(`FCM init failed — check FIREBASE_PRIVATE_KEY: ${String(err)}`);
    }
  }

  // ─── Token registry ─────────────────────────────────────────────────

  /** Register/refresh a device token. Called by Flutter and the web app on startup. */
  async saveToken(userId: string, fcmToken: string, platform: 'android' | 'ios' | 'web' = 'android') {
    const admin = this.supabase.admin();
    const { error } = await admin.from('device_tokens').upsert(
      { user_id: userId, token: fcmToken, platform, last_seen_at: new Date().toISOString() },
      { onConflict: 'token' },
    );
    if (error) throw dbError(error);
    // Back-compat: keep the legacy single token on the profile.
    await admin.from('profiles').update({ fcm_token: fcmToken, updated_at: new Date().toISOString() }).eq('id', userId);
    return { saved: true };
  }

  /**
   * Remove one device on logout. Every device only when asked for by name:
   * a browser that never had push used to sign out without a token, and that
   * silently switched off notifications on the user's phone.
   */
  async clearToken(userId: string, fcmToken?: string, allDevices = false) {
    if (!fcmToken && !allDevices) return { cleared: false };
    const admin = this.supabase.admin();
    let q = admin.from('device_tokens').delete().eq('user_id', userId);
    if (!allDevices) q = q.eq('token', fcmToken!);
    const { error } = await q;
    if (error) throw dbError(error);
    // The legacy single token goes too, or tokensFor() would still find this device.
    let p = admin.from('profiles').update({ fcm_token: null }).eq('id', userId);
    if (!allDevices) p = p.eq('fcm_token', fcmToken!);
    await p;
    return { cleared: true };
  }

  private async tokensFor(userId: string): Promise<string[]> {
    const { data } = await this.supabase.admin().from('device_tokens').select('token').eq('user_id', userId);
    const tokens = (data ?? []).map((r: any) => r.token as string);
    if (tokens.length) return tokens;
    // Fallback to the legacy single token.
    const { data: p } = await this.supabase.admin().from('profiles').select('fcm_token').eq('id', userId).maybeSingle();
    return p?.fcm_token ? [p.fcm_token] : [];
  }

  // ─── Core send (multi-device) + feed persistence ────────────────────

  /**
   * Send to every device a user has, and persist the message to their in-app
   * feed. Silently no-ops for push when FCM is disabled, but STILL writes the
   * feed row so the inbox works without Firebase configured.
   */
  async sendToUser(userId: string, raw: Bilingual, data?: Record<string, string>, businessId?: string | null) {
    // Defensive: strip emoji from every title/body, whether it came from the
    // catalog or an ad-hoc caller, before it is persisted OR pushed.
    const n = sanitizeBilingual(raw);
    const type = data?.type ?? 'general';
    const id = await this.persist(userId, businessId ?? null, type, n, data);

    await this.push(userId, n, {
      ...data, type,
      ...(id ? { notification_id: id } : {}),
      ...(businessId ? { business_id: businessId } : {}),
    });
  }

  /** FCM to every device the user has, in their language. No-op without Firebase. */
  private async push(userId: string, n: Bilingual, data?: Record<string, string>) {
    if (!this.ready) return;
    // Muted topics and quiet hours stop the push, never the inbox row.
    if (!shouldPush(data?.type ?? 'general', await this.preferencesOf(userId))) return;
    const tokens = await this.tokensFor(userId);
    if (!tokens.length) return;

    const [isAr, unread] = await Promise.all([this.isArabic(userId), this.unreadCount(userId)]);
    const target = withTarget(data ?? {});
    // The same news about the same thing replaces the older banner instead of stacking.
    const about = target.invoice_id ?? target.entity_id ?? target.conversationId;
    const tag = about ? `${target.type}-${about}`.slice(0, 64) : undefined;
    const title = isAr ? n.titleAr : n.titleEn;
    const body = isAr ? n.bodyAr : n.bodyEn;

    try {
      const res = await this.fcm!.sendEachForMulticast({
        tokens,
        notification: { title, body },
        data: { ...target, click_action: 'FLUTTER_NOTIFICATION_CLICK' },
        // High priority wakes a sleeping phone; the channel makes it pop up, ring and
        // show on the lock screen as far as the user's own settings allow.
        android: { priority: 'high', ttl: '86400s', notification: { channelId: 'raqimo_main', sound: 'default', tag, count: unread } },
        apns: { headers: { 'apns-priority': '10' }, payload: { aps: { sound: 'default', badge: unread, 'thread-id': target.route } } },
        webpush: { headers: { Urgency: 'high', TTL: '86400' }, notification: { title, body, icon: '/icon-192.png', badge: '/favicon-48.png', tag, lang: isAr ? 'ar' : 'en', dir: isAr ? 'rtl' : 'ltr' } },
      });
      // Prune tokens Firebase reports as permanently invalid.
      const dead: string[] = [];
      res.responses.forEach((r, i) => {
        const code = (r.error as any)?.code;
        if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') {
          dead.push(tokens[i]);
        }
      });
      if (dead.length) await this.supabase.admin().from('device_tokens').delete().in('token', dead);
      // Log at a PROD-VISIBLE level (not debug, which prod filters). When any
      // send fails, surface the exact per-token FCM error codes so the cause
      // (unregistered token vs mismatched-credential vs invalid-argument) is
      // obvious from one log line instead of a bare success count.
      if (res.successCount < tokens.length) {
        const codes = res.responses
          .map((r) => (r.error as { code?: string } | undefined)?.code)
          .filter(Boolean);
        this.logger.warn(
          `FCM → user ${userId.slice(0, 8)}…: ${res.successCount}/${tokens.length} ok` +
            ` (pruned ${dead.length}); errors: ${codes.join(', ') || 'none'}`,
        );
      } else {
        this.logger.log(`FCM → user ${userId.slice(0, 8)}…: ${res.successCount}/${tokens.length} ok`);
      }
    } catch (err) {
      this.logger.warn(`FCM send failed for ${userId.slice(0, 8)}…: ${String(err)}`);
    }
  }

  /**
   * Deliver notifications the DATABASE wrote (Business OS events: orders,
   * deliveries, tasks, leave, stock…) to devices. Rows are claimed atomically
   * (claim_pending_pushes) so the post-request flush and the scheduled sweep
   * never push the same row twice. Returns how many were delivered.
   */
  async pushPending(limit = 200): Promise<number> {
    const { data, error } = await this.supabase.admin().rpc('claim_pending_pushes', { p_limit: limit });
    if (error) {
      this.logger.warn(`claim_pending_pushes failed: ${error.message}`);
      return 0;
    }
    const rows = (data ?? []) as Array<{ user_id: string; type: string; title_en: string; title_ar: string; body_en: string; body_ar: string; data: Record<string, unknown> | null; business_id: string | null; id: string }>;
    for (const r of rows) {
      const payload: Record<string, string> = { notification_id: r.id, type: r.type };
      if (r.business_id) payload.business_id = r.business_id;
      for (const [k, v] of Object.entries(r.data ?? {})) if (v !== null && v !== undefined) payload[k] = String(v);
      await this.push(r.user_id, { titleEn: r.title_en, titleAr: r.title_ar, bodyEn: r.body_en, bodyAr: r.body_ar }, payload);
    }
    return rows.length;
  }

  /** For sending. Unreadable choices never silence a push. */
  private async preferencesOf(userId: string): Promise<NotificationPreferences> {
    const { data } = await this.supabase.admin().from('profiles').select('notification_prefs').eq('id', userId).maybeSingle();
    return readPreferences((data as { notification_prefs?: unknown } | null)?.notification_prefs);
  }

  /** The switches as the person sees them, with their names, so both clients list the same ones. */
  private describe(p: NotificationPreferences) {
    return { groups: NOTIFICATION_GROUPS.map((id) => ({ id, label: GROUP_LABELS[id], enabled: !p.muted.includes(id) })), quiet: p.quiet };
  }

  async preferences(token: string, userId: string) {
    const { data, error } = await this.supabase.forUser(token).from('profiles').select('notification_prefs').eq('id', userId).maybeSingle();
    if (error) throw dbError(error);
    return this.describe(readPreferences(data?.notification_prefs));
  }

  async savePreferences(token: string, userId: string, change: { muted?: string[]; quiet?: { from: string; to: string } | null }) {
    const db = this.supabase.forUser(token);
    const { data: cur, error } = await db.from('profiles').select('notification_prefs').eq('id', userId).maybeSingle();
    if (error) throw dbError(error);
    const next = readPreferences({ ...readPreferences(cur?.notification_prefs), ...change });
    const { error: failed } = await db.from('profiles').upsert({ id: userId, notification_prefs: next }, { onConflict: 'id' });
    if (failed) throw dbError(failed);
    return this.describe(next);
  }

  /** Unread rows, for the number on the app icon. Never blocks a push. */
  private async unreadCount(userId: string): Promise<number | undefined> {
    const { count, error } = await this.supabase.admin().from('notifications')
      .select('id', { count: 'exact', head: true }).eq('user_id', userId).is('read_at', null);
    return error || count == null ? undefined : count;
  }

  private async isArabic(userId: string): Promise<boolean> {
    const { data } = await this.supabase.admin().from('profiles').select('locale').eq('id', userId).maybeSingle();
    return data?.locale === 'ar';
  }

  private async persist(userId: string, businessId: string | null, type: string, n: Bilingual, data?: Record<string, string>): Promise<string | null> {
    try {
      // supabase-js returns { error } instead of throwing: check it, or a
      // rejected row (e.g. an unknown type) vanishes without a trace.
      const { data: row, error } = await this.supabase.admin().from('notifications').insert({
        user_id: userId, business_id: businessId, type,
        title_en: n.titleEn, title_ar: n.titleAr, body_en: n.bodyEn, body_ar: n.bodyAr,
        data: data ?? null,
        // Pushed inline by sendToUser, so the sweep must not push it again.
        pushed_at: new Date().toISOString(),
      }).select('id').maybeSingle();
      if (error) this.logger.warn(`notification feed insert failed (${type}): ${error.message}`);
      return (row as { id?: string } | null)?.id ?? null;
    } catch (err) {
      this.logger.warn(`notification feed insert skipped: ${(err as Error).message}`);
      return null;
    }
  }

  /** Resolve a business's owner user id (used to notify on public/customer events). */
  async ownerOf(businessId: string): Promise<string | null> {
    const { data } = await this.supabase.admin().from('businesses').select('owner_id').eq('id', businessId).maybeSingle();
    return (data as any)?.owner_id ?? null;
  }

  // ─── In-app feed ─────────────────────────────────────────────────────

  async feed(token: string, userId: string, unreadOnly = false) {
    const db = this.supabase.forUser(token);
    let q = db.from('notifications')
      .select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(100);
    if (unreadOnly) q = q.is('read_at', null);
    // Unread badge is a true COUNT(*) WHERE read_at IS NULL — never derived from
    // the capped page above (which would undercount past 100 notifications).
    const [{ data, error }, { count, error: countErr }] = await Promise.all([
      q,
      db.from('notifications').select('id', { count: 'exact', head: true }).eq('user_id', userId).is('read_at', null),
    ]);
    if (error) throw dbError(error);
    if (countErr) throw dbError(countErr);
    return { data: data ?? [], unread: count ?? 0 };
  }

  async markRead(token: string, userId: string, id: string) {
    const { error } = await this.supabase.forUser(token).from('notifications')
      .update({ read_at: new Date().toISOString() }).eq('user_id', userId).eq('id', id);
    if (error) throw dbError(error);
    return { id, read: true };
  }

  async markAllRead(token: string, userId: string) {
    const { error } = await this.supabase.forUser(token).from('notifications')
      .update({ read_at: new Date().toISOString() }).eq('user_id', userId).is('read_at', null);
    if (error) throw dbError(error);
    return { ok: true };
  }

  // ─── Account health ──────────────────────────────────────────────────

  /**
   * How complete is the account? Drives the onboarding nudge notification and a
   * progress card in the UI. Scores concrete, actionable items the owner can fix.
   */
  async accountHealth(token: string, businessId: string) {
    const db = this.supabase.forUser(token);
    const biz = (await myBusinesses(db)).find((x) => x.id === businessId);
    const [{ count: customers }, { count: products }, { count: invoices }] = await Promise.all([
      db.from('customers').select('id', { count: 'exact', head: true }).eq('business_id', businessId),
      db.from('products').select('id', { count: 'exact', head: true }).eq('business_id', businessId),
      db.from('invoices').select('id', { count: 'exact', head: true }).eq('business_id', businessId),
    ]);
    const b: any = biz ?? {};
    const checks = [
      { key: 'business_name', done: !!b.name, labelEn: 'Add your business name', labelAr: 'أضف اسم نشاطك' },
      { key: 'tax_number', done: !!b.tax_number, labelEn: 'Add your tax registration number', labelAr: 'أضف الرقم الضريبي' },
      { key: 'logo', done: !!b.logo_url, labelEn: 'Upload your logo', labelAr: 'أضف شعار نشاطك' },
      { key: 'contact', done: !!(b.phone || b.address), labelEn: 'Add phone or address', labelAr: 'أضف رقم الهاتف أو العنوان' },
      { key: 'payment_method', done: !!(b.bank_iban || b.instapay_handle || b.wallet_number), labelEn: 'Add a way to get paid (bank / InstaPay / wallet)', labelAr: 'أضف وسيلة استلام المدفوعات' },
      { key: 'first_customer', done: (customers ?? 0) > 0, labelEn: 'Add your first customer', labelAr: 'أضف أول عميل' },
      { key: 'first_product', done: (products ?? 0) > 0, labelEn: 'Add a product or service', labelAr: 'أضف منتجاً أو خدمة' },
      { key: 'first_invoice', done: (invoices ?? 0) > 0, labelEn: 'Create your first invoice', labelAr: 'أنشئ أول فاتورة' },
    ];
    const done = checks.filter((c) => c.done).length;
    const pct = Math.round((done / checks.length) * 100);
    return { percent: pct, completed: done, total: checks.length, missing: checks.filter((c) => !c.done) };
  }

  /** Welcome + account-health nudge when a new account/business is created. */
  async notifyAccountCreated(params: { userId: string; businessId: string; percent: number; missingCount: number }) {
    return this.sendToUser(
      params.userId,
      catalog.account_health({ percent: params.percent, missingCount: params.missingCount }),
      { type: 'account_health', percent: String(params.percent) },
      params.businessId,
    );
  }

  // ─── Invoice lifecycle ───────────────────────────────────────────────

  /**
   * The customer opened a shared invoice. The public-link function already
   * de-duplicates (at most one "viewed" notification per invoice per 6 hours),
   * so this only resolves who to tell and what to say.
   */
  async notifyInvoiceViewedById(invoiceId: string) {
    const { data } = await this.supabase.admin().from('invoices')
      .select('id, business_id, invoice_number, customer:customers(name)')
      .eq('id', invoiceId).maybeSingle();
    const inv = data as any;
    if (!inv) return;
    const owner = await this.ownerOf(inv.business_id);
    if (!owner) return;
    const who = inv.customer?.name || 'Your customer';
    const whoAr = inv.customer?.name || 'العميل';
    return this.sendToUser(
      owner,
      catalog.invoice_viewed({ who, whoAr, invoiceNumber: inv.invoice_number }),
      invoiceData('invoice_viewed', inv.invoice_number, inv.id),
      inv.business_id,
    );
  }

  async notifyInvoicePaid(params: { userId: string; businessId: string; invoiceNumber: string; amount: number; currency: string; invoiceId?: string }) {
    return this.sendToUser(
      params.userId,
      catalog.payment_received({ amount: params.amount, currency: params.currency, invoiceNumber: params.invoiceNumber }),
      invoiceData('payment_received', params.invoiceNumber, params.invoiceId),
      params.businessId,
    );
  }

  /** Notify a business owner when a payment is received (kept for existing callers). */
  async notifyPaymentReceived(params: { businessOwnerId: string; businessId?: string; invoiceNumber: string; amount: number; currency: string; invoiceId?: string }) {
    return this.sendToUser(
      params.businessOwnerId,
      catalog.payment_received({ amount: params.amount, currency: params.currency, invoiceNumber: params.invoiceNumber }),
      invoiceData('payment_received', params.invoiceNumber, params.invoiceId),
      params.businessId,
    );
  }

  async notifyInvoiceOverdue(params: { businessOwnerId: string; businessId?: string; invoiceNumber: string; customerName: string; amountDue: number; currency: string; invoiceId?: string }) {
    return this.sendToUser(
      params.businessOwnerId,
      catalog.overdue_alert({ customerName: params.customerName, amountDue: params.amountDue, currency: params.currency, invoiceNumber: params.invoiceNumber }),
      invoiceData('overdue_alert', params.invoiceNumber, params.invoiceId),
      params.businessId,
    );
  }

  async notifyInstallmentDue(params: { userId: string; businessId: string; invoiceNumber: string; amount: number; currency: string; dueDate: string; invoiceId?: string }) {
    return this.sendToUser(
      params.userId,
      catalog.installment_due({ amount: params.amount, currency: params.currency, dueDate: params.dueDate, invoiceNumber: params.invoiceNumber }),
      invoiceData('installment_due', params.invoiceNumber, params.invoiceId),
      params.businessId,
    );
  }

  async notifySubscriptionActivated(params: { businessOwnerId: string; plan: string }) {
    return this.sendToUser(
      params.businessOwnerId,
      catalog.subscription_activated({ plan: params.plan }),
      { type: 'subscription_activated', plan: params.plan },
    );
  }
}

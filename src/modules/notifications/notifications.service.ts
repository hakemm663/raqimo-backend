import { BadRequestException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { initializeApp, getApps, cert, App } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { SupabaseService } from '../../supabase/supabase.service';
import { loadEnv } from '../../config/env';

type Bilingual = { titleEn: string; titleAr: string; bodyEn: string; bodyAr: string };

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
  private app?: App;

  constructor(private readonly supabase: SupabaseService) {}

  onModuleInit() {
    const env = loadEnv();
    if (!env.FIREBASE_PROJECT_ID || !env.FIREBASE_CLIENT_EMAIL || !env.FIREBASE_PRIVATE_KEY) {
      this.logger.warn('FCM disabled — set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY to enable.');
      return;
    }
    const existing = getApps();
    this.app = existing.length
      ? existing[0]
      : initializeApp({
          credential: cert({
            projectId: env.FIREBASE_PROJECT_ID,
            clientEmail: env.FIREBASE_CLIENT_EMAIL,
            privateKey: env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
          }),
        });
    this.ready = true;
    this.logger.log(`FCM ready (project: ${env.FIREBASE_PROJECT_ID})`);
  }

  // ─── Token registry ─────────────────────────────────────────────────

  /** Register/refresh a device token. Called by Flutter and the web app on startup. */
  async saveToken(userId: string, fcmToken: string, platform: 'android' | 'ios' | 'web' = 'android') {
    const admin = this.supabase.admin();
    const { error } = await admin.from('device_tokens').upsert(
      { user_id: userId, token: fcmToken, platform, last_seen_at: new Date().toISOString() },
      { onConflict: 'token' },
    );
    if (error) throw new BadRequestException(`Could not save token: ${error.message}`);
    // Back-compat: keep the legacy single token on the profile.
    await admin.from('profiles').update({ fcm_token: fcmToken, updated_at: new Date().toISOString() }).eq('id', userId);
    return { saved: true };
  }

  /** Remove one device token (on logout) or all of a user's tokens. */
  async clearToken(userId: string, fcmToken?: string) {
    const admin = this.supabase.admin();
    let q = admin.from('device_tokens').delete().eq('user_id', userId);
    if (fcmToken) q = q.eq('token', fcmToken);
    await q;
    if (!fcmToken) await admin.from('profiles').update({ fcm_token: null }).eq('id', userId);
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
  async sendToUser(userId: string, n: Bilingual, data?: Record<string, string>, businessId?: string | null) {
    const type = data?.type ?? 'general';
    await this.persist(userId, businessId ?? null, type, n, data);

    if (!this.ready) return;
    const tokens = await this.tokensFor(userId);
    if (!tokens.length) return;

    const isAr = await this.isArabic(userId);
    const title = isAr ? n.titleAr : n.titleEn;
    const body = isAr ? n.bodyAr : n.bodyEn;

    try {
      const res = await getMessaging(this.app).sendEachForMulticast({
        tokens,
        notification: { title, body },
        data: { ...data, click_action: 'FLUTTER_NOTIFICATION_CLICK' },
        android: { priority: 'high', notification: { channelId: 'raqimo_main' } },
        apns: { payload: { aps: { sound: 'default' } } },
        webpush: { notification: { title, body, icon: '/icons/icon-192.png' } },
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
      this.logger.debug(`FCM → user ${userId.slice(0, 8)}…: ${res.successCount}/${tokens.length} ok`);
    } catch (err) {
      this.logger.warn(`FCM send failed for ${userId.slice(0, 8)}…: ${String(err)}`);
    }
  }

  private async isArabic(userId: string): Promise<boolean> {
    const { data } = await this.supabase.admin().from('profiles').select('locale').eq('id', userId).maybeSingle();
    return data?.locale === 'ar';
  }

  private async persist(userId: string, businessId: string | null, type: string, n: Bilingual, data?: Record<string, string>) {
    try {
      await this.supabase.admin().from('notifications').insert({
        user_id: userId, business_id: businessId, type,
        title_en: n.titleEn, title_ar: n.titleAr, body_en: n.bodyEn, body_ar: n.bodyAr,
        data: data ?? null,
      });
    } catch (err) {
      this.logger.warn(`notification feed insert skipped: ${(err as Error).message}`);
    }
  }

  /** Resolve a business's owner user id (used to notify on public/customer events). */
  async ownerOf(businessId: string): Promise<string | null> {
    const { data } = await this.supabase.admin().from('businesses').select('owner_id').eq('id', businessId).maybeSingle();
    return (data as any)?.owner_id ?? null;
  }

  // ─── In-app feed ─────────────────────────────────────────────────────

  async feed(token: string, userId: string, unreadOnly = false) {
    let q = this.supabase.forUser(token).from('notifications')
      .select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(100);
    if (unreadOnly) q = q.is('read_at', null);
    const { data, error } = await q;
    if (error) throw new BadRequestException(error.message);
    const unread = (data ?? []).filter((r: any) => !r.read_at).length;
    return { data: data ?? [], unread };
  }

  async markRead(token: string, userId: string, id: string) {
    const { error } = await this.supabase.forUser(token).from('notifications')
      .update({ read_at: new Date().toISOString() }).eq('user_id', userId).eq('id', id);
    if (error) throw new BadRequestException(error.message);
    return { id, read: true };
  }

  async markAllRead(token: string, userId: string) {
    const { error } = await this.supabase.forUser(token).from('notifications')
      .update({ read_at: new Date().toISOString() }).eq('user_id', userId).is('read_at', null);
    if (error) throw new BadRequestException(error.message);
    return { ok: true };
  }

  // ─── Account health ──────────────────────────────────────────────────

  /**
   * How complete is the account? Drives the onboarding nudge notification and a
   * progress card in the UI. Scores concrete, actionable items the owner can fix.
   */
  async accountHealth(token: string, businessId: string) {
    const db = this.supabase.forUser(token);
    const { data: biz } = await db.from('businesses')
      .select('name, tax_number, logo_url, phone, address, bank_iban, instapay_handle, wallet_number')
      .eq('id', businessId).maybeSingle();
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
      {
        titleEn: 'Welcome to Raqimo 🎉',
        titleAr: 'أهلاً بك في رقيمو 🎉',
        bodyEn: `Your account is ${params.percent}% complete — ${params.missingCount} quick step(s) left to unlock everything.`,
        bodyAr: `اكتمل حسابك بنسبة ${params.percent}% — تبقّى ${params.missingCount} خطوة سريعة لتفعيل كل المزايا.`,
      },
      { type: 'account_health', percent: String(params.percent) },
      params.businessId,
    );
  }

  // ─── Invoice lifecycle ───────────────────────────────────────────────

  async notifyInvoiceViewed(params: { businessId: string; invoiceNumber: string; customerName?: string }) {
    const owner = await this.ownerOf(params.businessId);
    if (!owner) return;
    // Dedupe: at most one "viewed" push per invoice per 6 hours, so a customer
    // refreshing the page doesn't spam the owner.
    try {
      const since = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
      const { count } = await this.supabase.admin().from('notifications')
        .select('id', { count: 'exact', head: true })
        .eq('business_id', params.businessId).eq('type', 'invoice_viewed')
        .filter('data->>invoice_number', 'eq', params.invoiceNumber).gte('created_at', since);
      if ((count ?? 0) > 0) return;
    } catch { /* if the dedupe check fails, fall through and notify */ }
    const who = params.customerName || 'Your customer';
    const whoAr = params.customerName || 'العميل';
    return this.sendToUser(
      owner,
      {
        titleEn: 'Invoice viewed 👀',
        titleAr: 'تمت مشاهدة الفاتورة 👀',
        bodyEn: `${who} just opened invoice ${params.invoiceNumber}.`,
        bodyAr: `${whoAr} فتح الفاتورة ${params.invoiceNumber} الآن.`,
      },
      { type: 'invoice_viewed', invoice_number: params.invoiceNumber },
      params.businessId,
    );
  }

  async notifyInvoicePaid(params: { userId: string; businessId: string; invoiceNumber: string; amount: number; currency: string }) {
    return this.sendToUser(
      params.userId,
      {
        titleEn: 'Payment received 💰',
        titleAr: 'تم استلام دفعة 💰',
        bodyEn: `${params.amount} ${params.currency} received for invoice ${params.invoiceNumber}.`,
        bodyAr: `تم استلام ${params.amount} ${params.currency} للفاتورة ${params.invoiceNumber}.`,
      },
      { type: 'payment_received', invoice_number: params.invoiceNumber },
      params.businessId,
    );
  }

  /** Notify a business owner when a payment is received (kept for existing callers). */
  async notifyPaymentReceived(params: { businessOwnerId: string; invoiceNumber: string; amount: number; currency: string }) {
    return this.sendToUser(
      params.businessOwnerId,
      {
        titleEn: 'Payment Received 💰',
        titleAr: 'تم استلام دفعة 💰',
        bodyEn: `${params.amount} ${params.currency} received for invoice ${params.invoiceNumber}`,
        bodyAr: `تم استلام ${params.amount} ${params.currency} للفاتورة ${params.invoiceNumber}`,
      },
      { type: 'payment_received', invoice_number: params.invoiceNumber },
    );
  }

  async notifyInvoiceOverdue(params: { businessOwnerId: string; invoiceNumber: string; customerName: string; amountDue: number; currency: string }) {
    return this.sendToUser(
      params.businessOwnerId,
      {
        titleEn: 'Invoice Overdue',
        titleAr: 'فاتورة متأخرة',
        bodyEn: `${params.customerName} owes ${params.amountDue} ${params.currency} (${params.invoiceNumber})`,
        bodyAr: `${params.customerName} مدين بـ ${params.amountDue} ${params.currency} (${params.invoiceNumber})`,
      },
      { type: 'overdue_alert', invoice_number: params.invoiceNumber },
    );
  }

  async notifyInstallmentDue(params: { userId: string; businessId: string; invoiceNumber: string; amount: number; currency: string; dueDate: string }) {
    return this.sendToUser(
      params.userId,
      {
        titleEn: 'Payment due soon ⏰',
        titleAr: 'دفعة مستحقة قريباً ⏰',
        bodyEn: `${params.amount} ${params.currency} due on ${params.dueDate} for invoice ${params.invoiceNumber}.`,
        bodyAr: `${params.amount} ${params.currency} مستحقة بتاريخ ${params.dueDate} للفاتورة ${params.invoiceNumber}.`,
      },
      { type: 'installment_due', invoice_number: params.invoiceNumber },
      params.businessId,
    );
  }

  async notifySubscriptionActivated(params: { businessOwnerId: string; plan: string }) {
    return this.sendToUser(
      params.businessOwnerId,
      {
        titleEn: 'Subscription Activated',
        titleAr: 'تم تفعيل الاشتراك',
        bodyEn: `Your Raqimo ${params.plan} plan is now active. Welcome!`,
        bodyAr: `تم تفعيل خطة ${params.plan} بنجاح. أهلاً بك!`,
      },
      { type: 'subscription_activated', plan: params.plan },
    );
  }
}

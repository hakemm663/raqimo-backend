import { Injectable, Logger } from '@nestjs/common';
import { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseService } from '../../supabase/supabase.service';
import { EmailService } from '../../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import type { Bilingual } from '../notifications/notification-catalog';
import { loadEnv } from '../../config/env';
import { reportError } from '../../config/error-reporter';
import { PLANS } from '../billing/billing.service';
import { LifecycleBusiness, Progress, trialDayEmail, trialEndedEmail, welcomeEmail, Mail } from './lifecycle.emails';

type Kind = 'welcome' | 'trial_day' | 'trial_ended';
const DAY = 86_400_000;
const TRIAL_DAYS = PLANS.trial.daysValid;
/** "22 Dec" in Cairo time, for short in-app text. */
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Cairo' });

export interface LifecycleScope {
  /** Only this business (manual runs / testing). */
  businessId?: string;
}

/**
 * Owner lifecycle emails, sent by the cron jobs with no user signed in
 * (service role, like JobsService):
 *
 *  - welcome      — once, minutes after a business starts its trial (run-events);
 *  - trial_day    — once a day during the trial when the owner hasn't been back
 *                   in 24 h, and every day in the last 2 days (run-daily);
 *  - trial_ended  — once, when the trial runs out without a paid plan (run-daily).
 *
 * Every send is claimed in `lifecycle_emails` first (unique per business, kind
 * and Cairo day; welcome and trial_ended once ever), so overlapping or repeated
 * runs never email twice. A failed delivery releases the claim to retry later.
 */
@Injectable()
export class LifecycleService {
  private readonly logger = new Logger(LifecycleService.name);
  private readonly env = loadEnv();
  constructor(
    private readonly supabase: SupabaseService,
    private readonly email: EmailService,
    private readonly notifications: NotificationsService,
  ) {}

  private get db(): SupabaseClient { return this.supabase.admin(); }
  private get appUrl(): string { return this.env.APP_URL.replace(/\/$/, ''); }

  async runAll(scope: LifecycleScope = {}) {
    const welcome = await this.sendWelcomes(scope);
    const trialEnded = await this.sendTrialEnded(scope);
    const trialDay = await this.sendTrialDays(scope);
    return { welcome, trialDay, trialEnded };
  }

  /** Businesses whose welcome was attempted recently in this instance (avoids a retry storm on every /me). */
  private readonly welcomeTried = new Map<string, number>();

  /**
   * Welcome on first sign-in. Sign-up creates the business by database trigger, so
   * POST /businesses (and its welcome) never runs for most owners — the app's
   * bootstrap call (GET /me) is the one request every new owner makes.
   * Cheap when already sent (one indexed lookup), throttled per business, never throws.
   */
  async ensureWelcome(businessId: string): Promise<void> {
    const last = this.welcomeTried.get(businessId) ?? 0;
    if (Date.now() - last < 15 * 60_000) return;
    this.welcomeTried.set(businessId, Date.now());
    try {
      const { data: done } = await this.db.from('lifecycle_emails').select('id').eq('business_id', businessId).eq('kind', 'welcome').limit(1);
      if (done?.length) return;
      await this.sendWelcomes({ businessId });
    } catch (e) {
      reportError('lifecycle.ensureWelcome', e);
    }
  }

  /** Welcome email for trials that started in the last 3 days. */
  async sendWelcomes(scope: LifecycleScope = {}): Promise<number> {
    let q = this.db.from('subscriptions').select('business_id, current_period_start, current_period_end')
      .eq('plan', 'trial').gte('current_period_start', new Date(Date.now() - 3 * DAY).toISOString()).limit(200);
    if (scope.businessId) q = q.eq('business_id', scope.businessId);
    const { data, error } = await q;
    if (error) { reportError('lifecycle.welcome', error); return 0; }
    let sent = 0;
    for (const sub of data ?? []) {
      const b = await this.business(sub.business_id);
      if (!b) continue;
      const bell = {
        titleEn: `Welcome to Raqimo — ${TRIAL_DAYS} days free`,
        titleAr: `أهلًا بك في رقيمو — ${TRIAL_DAYS} أيام مجانًا`,
        bodyEn: `Every feature is unlocked until ${day(sub.current_period_end)}. Start with your first customer or invoice.`,
        bodyAr: `كل المميزات مفتوحة حتى ${day(sub.current_period_end)}. ابدأ بأول عميل أو فاتورة.`,
      };
      if (await this.deliver(sub.business_id, 'welcome', b, welcomeEmail(b.info, sub.current_period_end), bell)) sent++;
    }
    return sent;
  }

  /** Daily countdown during the trial. */
  async sendTrialDays(scope: LifecycleScope = {}): Promise<number> {
    const now = Date.now();
    let q = this.db.from('subscriptions').select('business_id, current_period_start, current_period_end')
      .eq('plan', 'trial').eq('status', 'trialing').gt('current_period_end', new Date(now).toISOString()).limit(500);
    if (scope.businessId) q = q.eq('business_id', scope.businessId);
    const { data, error } = await q;
    if (error) { reportError('lifecycle.trialDays', error); return 0; }
    const cheapest = Math.min(...(['starter', 'pro', 'business'] as const).map((k) => PLANS[k].amountCents / 100));
    let sent = 0;
    for (const sub of data ?? []) {
      const end = new Date(sub.current_period_end).getTime();
      const start = new Date(sub.current_period_start).getTime();
      if (now - start < 20 * 3600_000) continue; // the welcome email covers day one
      const daysLeft = Math.max(1, Math.ceil((end - now) / DAY));
      const b = await this.business(sub.business_id);
      if (!b) continue;
      const urgent = daysLeft <= 2;
      if (!urgent && (await this.activeSince(sub.business_id, b.ownerId, now - DAY))) continue;
      const progress = await this.progress(sub.business_id);
      const mail = trialDayEmail(b.info, { daysLeft, trialDays: TRIAL_DAYS, trialEndsAt: sub.current_period_end, progress, cheapestPlanEgp: cheapest });
      const bell = {
        titleEn: daysLeft === 1 ? 'Last day of your free trial' : `${daysLeft} days left in your free trial`,
        titleAr: daysLeft === 1 ? 'آخر يوم في التجربة المجانية' : `متبقٍ ${daysLeft} أيام في التجربة المجانية`,
        bodyEn: `Pick a plan before ${day(sub.current_period_end)} to keep Raqimo running. Plans start at ${cheapest} EGP a month.`,
        bodyAr: `اختر خطة قبل ${day(sub.current_period_end)} ليستمر رقيمو في العمل. الخطط تبدأ من ${cheapest} جنيه شهريًا.`,
      };
      if (await this.deliver(sub.business_id, 'trial_day', b, mail, bell)) sent++;
    }
    return sent;
  }

  /** "Your trial ended" for trials that ran out in the last 14 days with no paid plan. */
  async sendTrialEnded(scope: LifecycleScope = {}): Promise<number> {
    const now = Date.now();
    let q = this.db.from('subscriptions').select('business_id, status, current_period_end')
      .eq('plan', 'trial').lt('current_period_end', new Date(now).toISOString())
      .gte('current_period_end', new Date(now - 14 * DAY).toISOString()).limit(200);
    if (scope.businessId) q = q.eq('business_id', scope.businessId);
    const { data, error } = await q;
    if (error) { reportError('lifecycle.trialEnded', error); return 0; }
    const plans = (['starter', 'pro', 'business'] as const).map((k) => ({
      nameEn: PLANS[k].nameEn, nameAr: PLANS[k].nameAr, priceEgp: PLANS[k].amountCents / 100,
      featuresEn: PLANS[k].featuresEn, featuresAr: PLANS[k].featuresAr,
    }));
    let sent = 0;
    for (const sub of data ?? []) {
      const { count } = await this.db.from('subscriptions').select('id', { count: 'exact', head: true })
        .eq('business_id', sub.business_id).in('plan', ['starter', 'pro', 'business']).eq('status', 'active');
      if (count) continue; // already paying
      const b = await this.business(sub.business_id);
      if (!b) continue;
      const bell = {
        titleEn: 'Your free trial has ended',
        titleAr: 'انتهت التجربة المجانية',
        bodyEn: 'Choose a plan to keep using Raqimo. Your data is safe and waiting.',
        bodyAr: 'اختر خطة لمتابعة استخدام رقيمو. بياناتك محفوظة.',
      };
      if (await this.deliver(sub.business_id, 'trial_ended', b, trialEndedEmail(b.info, plans), bell)) sent++;
    }
    return sent;
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  /** Owner email, names and modules. Null when there is nobody to write to. */
  private async business(id: string): Promise<{ to: string; ownerId: string | null; info: LifecycleBusiness } | null> {
    const { data: biz } = await this.db.from('businesses')
      .select('id, name, business_name, owner_id, owner_name, email, business_type, enabled_modules').eq('id', id).maybeSingle();
    if (!biz) return null;
    let to: string | null = null;
    let fullName: string | null = null;
    if (biz.owner_id) {
      const { data: u } = await this.db.auth.admin.getUserById(biz.owner_id);
      to = u?.user?.email ?? null;
      fullName = (u?.user?.user_metadata?.full_name as string | undefined) ?? null;
    }
    to = to || biz.email || null;
    if (!to) return null;
    const { data: member } = biz.owner_id
      ? await this.db.from('business_members').select('display_name').eq('business_id', id).eq('user_id', biz.owner_id).maybeSingle()
      : { data: null };
    const ownerName = (member?.display_name || fullName || biz.owner_name || '').trim() || null;
    return {
      to,
      ownerId: biz.owner_id ?? null,
      info: {
        businessName: biz.business_name || biz.name || 'your business',
        ownerName: ownerName ? ownerName.split(/\s+/)[0] : null,
        businessType: biz.business_type ?? null,
        modules: Array.isArray(biz.enabled_modules) && biz.enabled_modules.length ? biz.enabled_modules : ['invoices', 'expenses', 'reports'],
        appUrl: this.appUrl,
      },
    };
  }

  /** Has the owner opened Raqimo or changed anything since `since`? */
  private async activeSince(businessId: string, ownerId: string | null, since: number): Promise<boolean> {
    if (!ownerId) return false;
    const iso = new Date(since).toISOString();
    const { data: m } = await this.db.from('business_members').select('last_active_at').eq('business_id', businessId).eq('user_id', ownerId).maybeSingle();
    if (m?.last_active_at && m.last_active_at >= iso) return true;
    const { count } = await this.db.from('business_events').select('id', { count: 'exact', head: true })
      .eq('business_id', businessId).eq('actor_user_id', ownerId).gte('created_at', iso);
    return !!count;
  }

  private async progress(businessId: string): Promise<Progress> {
    const count = async (table: string) => {
      const { count: n } = await this.db.from(table).select('id', { count: 'exact', head: true }).eq('business_id', businessId);
      return n ?? 0;
    };
    const [invoices, customers, products, expenses, proposals, orders] = await Promise.all(
      ['invoices', 'customers', 'products', 'expenses', 'proposals', 'orders'].map((t) => count(t).catch(() => 0)),
    );
    return { invoices, customers, products, expenses, proposals, orders };
  }

  /** Claim the send in the log, email, and release the claim if delivery failed.
   *  A delivered email also lands in the owner's in-app bell (and push). */
  private async deliver(
    businessId: string, kind: Kind, b: { to: string; ownerId: string | null }, mail: Mail, bell: Bilingual,
  ): Promise<boolean> {
    const { data: claim, error } = await this.db.from('lifecycle_emails')
      .insert({ business_id: businessId, kind, sent_to: b.to }).select('id').maybeSingle();
    if (error) {
      if (error.code !== '23505') reportError(`lifecycle.claim.${kind}`, error);
      return false; // already sent (today / ever)
    }
    const ok = await this.email.send({ to: b.to, subject: mail.subject, html: mail.html, text: mail.text });
    if (!ok) {
      await this.db.from('lifecycle_emails').delete().eq('id', claim!.id);
      this.logger.warn(`Lifecycle ${kind} email for ${businessId} was not delivered; will retry.`);
      return false;
    }
    if (b.ownerId) {
      await this.notifications
        .sendToUser(b.ownerId, bell, { type: kind === 'welcome' ? 'welcome' : kind, route: kind === 'welcome' ? 'home' : 'billing' }, businessId)
        .catch((e) => reportError(`lifecycle.bell.${kind}`, e));
    }
    return true;
  }
}

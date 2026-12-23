import { Injectable, Logger } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { EmailService } from '../../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { loadEnv } from '../../config/env';
import { reportError } from '../../config/error-reporter';
import { planActiveEmail, subscriptionConfirmEmail } from './billing.emails';
import { PLANS, type PlanId } from './plans';

const KIND = 'plan.announced';
const PAID: PlanId[] = ['starter', 'pro', 'business'];
/** A plan that started longer ago than this is old news. */
const FRESH_MS = 2 * 86_400_000;

export interface PlanPeriod { businessId: string; plan: PlanId; periodStart: string; periodEnd: string | null }
export interface PlanPayment { amountEgp: number; reference: string; card: { brand: string | null; last4: string | null } | null }

/**
 * Tells the owner their plan is on: the in-app bell (with push) and an email.
 *
 * The truth is the `subscriptions` row, not the way it changed. Paymob's
 * callback announces straight away with the payment; the five-minute sweep
 * announces anything else (a plan switched on by hand, a callback cut short).
 * One marker per business, plan and period in `business_events` keeps it to one
 * message. Service role: there is no signed-in user on either path.
 */
@Injectable()
export class PlanNoticeService {
  private readonly logger = new Logger(PlanNoticeService.name);
  private readonly env = loadEnv();
  constructor(
    private readonly supabase: SupabaseService,
    private readonly email: EmailService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Announce plans that started recently and were not announced yet. Returns how many were. */
  async sweep(): Promise<number> {
    const { data, error } = await this.supabase.admin().from('subscriptions')
      .select('business_id, plan, current_period_start, current_period_end')
      .in('plan', PAID).eq('status', 'active').gte('current_period_start', new Date(Date.now() - FRESH_MS).toISOString()).limit(200);
    if (error) { reportError('billing.planNotice.sweep', error); return 0; }
    let sent = 0;
    for (const s of data ?? []) {
      try {
        if (await this.announce({ businessId: s.business_id, plan: s.plan, periodStart: s.current_period_start, periodEnd: s.current_period_end })) sent++;
      } catch (e) { reportError('billing.planNotice', e); }
    }
    return sent;
  }

  async announce(p: PlanPeriod, payment?: PlanPayment): Promise<boolean> {
    if (!(await this.claim(p))) return false;
    const admin = this.supabase.admin();
    const plan = PLANS[p.plan];
    const { data: biz } = await admin.from('businesses').select('name, email, owner_id').eq('id', p.businessId).maybeSingle();
    if (!biz) return false;
    // The owner's sign-in address first: businesses.email is optional and often empty.
    const { data: u } = biz.owner_id ? await admin.auth.admin.getUserById(biz.owner_id) : { data: null };
    const to = u?.user?.email || biz.email || null;
    const until = p.periodEnd?.slice(0, 10);

    if (biz.owner_id) {
      await this.notifications.sendToUser(biz.owner_id, {
        titleEn: `${plan.nameEn} plan is active`,
        titleAr: `خطة ${plan.nameAr} مفعّلة`,
        bodyEn: payment ? `Payment of ${payment.amountEgp} EGP received. Renews on ${until}.` : `Everything in ${plan.nameEn} is open${until ? ` until ${until}` : ''}.`,
        bodyAr: payment ? `تم استلام ${payment.amountEgp} جنيه. التجديد في ${until}.` : `كل مميزات خطة ${plan.nameAr} متاحة${until ? ` حتى ${until}` : ''}.`,
      }, { type: 'subscription_activated', route: 'billing' }, p.businessId).catch((e) => reportError('billing.planNotice.bell', e));
    }
    if (to) {
      const names = { businessName: biz.name ?? 'your business', planNameEn: plan.nameEn, planNameAr: plan.nameAr, appUrl: this.env.APP_URL };
      const mail = payment
        ? subscriptionConfirmEmail({ ...names, ...payment, periodStart: p.periodStart, periodEnd: p.periodEnd ?? p.periodStart })
        : planActiveEmail({ ...names, featuresEn: plan.featuresEn, featuresAr: plan.featuresAr, periodEnd: p.periodEnd });
      if (!(await this.email.send({ to, subject: mail.subject, html: mail.html }))) {
        this.logger.warn(`Plan email for ${p.businessId} was not accepted; the in-app notice was sent.`);
      }
    }
    return true;
  }

  /** Insert the marker, then keep going only if ours is the first for this period (the callback and the sweep may meet). */
  private async claim(p: PlanPeriod): Promise<boolean> {
    const admin = this.supabase.admin();
    // Postgres and JavaScript print the same instant differently.
    const period = `${p.plan}:${new Date(p.periodStart).toISOString()}`;
    const mine = (columns: string) => admin.from('business_events').select(columns)
      .eq('business_id', p.businessId).eq('kind', KIND).eq('data->>period', period).order('id').limit(1);
    const { data: before, error } = await mine('id');
    if (error) throw error;
    if (before?.length) return false;
    const { data: row, error: insErr } = await admin.from('business_events')
      .insert({ business_id: p.businessId, entity_type: 'subscription', kind: KIND, actor_user_id: null, data: { period, plan: p.plan } })
      .select('id').single();
    if (insErr) throw insErr;
    const { data: first } = await mine('id');
    return (first?.[0] as unknown as { id: number } | undefined)?.id === row.id;
  }
}

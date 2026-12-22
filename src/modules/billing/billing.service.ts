import { BadRequestException, Injectable, InternalServerErrorException, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { PaymobService } from './paymob.service';
import { PaymentLinksService } from './payment-links.service';
import { EmailService } from '../../email/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuthUser } from '../../common/decorators/current-user.decorator';
import { StartCheckoutDto } from './billing.dto';
import { dbError } from '../../common/db/db-error';
import { subscriptionConfirmEmail, trialExpiryWarningEmail } from './billing.emails';
import { ENTITLEMENTS, entitlementFor } from './plan-entitlements';
import { loadEnv } from '../../config/env';

/** Prices in piastres (1 EGP = 100 pt). One place — a price never disagrees with itself. */
export const PLANS = {
  trial: {
    id: 'trial', nameEn: 'Free Trial', nameAr: 'تجربة مجانية', amountCents: 0,
    daysValid: 7, invoiceLimit: ENTITLEMENTS.trial.invoiceLimit, teamMembersLimit: ENTITLEMENTS.trial.teamMembersLimit,
    modules: ENTITLEMENTS.trial.modules,
    featuresEn: ['All Raqimo features for 7 days', 'No credit card required'],
    featuresAr: ['جميع ميزات رقيمو لمدة 7 أيام', 'لا حاجة لبطاقة ائتمان'],
  },
  starter: {
    id: 'starter', nameEn: 'Starter', nameAr: 'المبتدئ', amountCents: 79900,
    invoiceLimit: ENTITLEMENTS.starter.invoiceLimit, teamMembersLimit: ENTITLEMENTS.starter.teamMembersLimit,
    modules: ENTITLEMENTS.starter.modules,
    featuresEn: ['50 invoices a month', 'Up to 3 team members', 'Invoices, expenses, customers & products', 'Core reports', '30 Raqimo AI questions a day'],
    featuresAr: ['50 فاتورة شهريًا', 'حتى 3 أعضاء في الفريق', 'الفواتير والمصروفات والعملاء والمنتجات', 'التقارير الأساسية', '30 سؤالًا يوميًا لذكاء رقيمو'],
  },
  pro: {
    id: 'pro', nameEn: 'Pro', nameAr: 'برو', amountCents: 119900,
    invoiceLimit: ENTITLEMENTS.pro.invoiceLimit, teamMembersLimit: ENTITLEMENTS.pro.teamMembersLimit,
    modules: ENTITLEMENTS.pro.modules,
    featuresEn: ['Unlimited invoices', 'Up to 20 team members', 'Cashier screen, orders & stock', 'CRM, proposals, projects & deliveries', 'Attendance & leave', '300 Raqimo AI questions a day'],
    featuresAr: ['فواتير غير محدودة', 'حتى 20 عضوًا في الفريق', 'شاشة الكاشير والطلبات والمخزون', 'إدارة العملاء والعروض والمشاريع والتوصيل', 'الحضور والإجازات', '300 سؤال يوميًا لذكاء رقيمو'],
  },
  business: {
    id: 'business', nameEn: 'Business', nameAr: 'أعمال', amountCents: 299900,
    invoiceLimit: ENTITLEMENTS.business.invoiceLimit, teamMembersLimit: ENTITLEMENTS.business.teamMembersLimit,
    modules: ENTITLEMENTS.business.modules,
    featuresEn: ['Everything in Pro', 'Raqimo AI accountant & insights', 'Social inbox & marketing', 'Unlimited team members', '1,000 Raqimo AI questions a day'],
    featuresAr: ['كل مميزات برو', 'محاسب رقيمو الذكي والرؤى', 'صندوق الرسائل الاجتماعي والتسويق', 'أعضاء فريق بلا حدود', '1000 سؤال يوميًا لذكاء رقيمو'],
  },
} as const;

export type PlanId = keyof typeof PLANS;

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);
  private readonly env = loadEnv();

  constructor(
    private readonly supabase: SupabaseService,
    private readonly paymob: PaymobService,
    private readonly email: EmailService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly paymentLinks?: PaymentLinksService,
  ) {}

  plans() {
    return Object.values(PLANS)
      .filter((p) => p.id !== 'trial') // trial is auto-assigned; not shown in the plan picker
      .map((p) => ({
        ...p,
        priceEgp: p.amountCents / 100,
        cardPaymentsAvailable: this.paymob.enabled,
      }));
  }

  /** Current plan + feature access — the UI uses this to gate module access and show upgrade prompts. */
  async access(token: string, businessId: string) {
    const db = this.supabase.forUser(token);
    const { data: sub, error } = await db
      .from('subscriptions')
      .select('plan, status, current_period_start, current_period_end, cancel_at_period_end, card_last4, card_brand')
      .eq('business_id', businessId)
      .maybeSingle();
    if (error) throw dbError(error);

    const planId = (sub?.plan ?? 'expired') as string;
    const status = (sub?.status ?? 'expired') as string;
    const periodEnd = sub?.current_period_end ?? null;

    // Determine effective plan
    const now = new Date();
    const isExpiredTrial = planId === 'trial' && periodEnd && new Date(periodEnd) < now;
    const isActive = (status === 'active' || status === 'trialing') && (!periodEnd || new Date(periodEnd) > now);

    const effectivePlanId = isActive ? planId : 'expired';
    // One source for what the plan includes (plan-entitlements.ts) — the same numbers
    // /invoices/quota, invoice creation and team invites use. Legacy 'free' and
    // 'expired' get the Free allowance instead of nothing.
    const entitlement = entitlementFor(effectivePlanId);

    let trialDaysLeft: number | null = null;
    if (planId === 'trial' && periodEnd && !isExpiredTrial) {
      const msLeft = new Date(periodEnd).getTime() - now.getTime();
      trialDaysLeft = Math.ceil(msLeft / (1000 * 60 * 60 * 24));
    }

    return {
      plan: effectivePlanId,
      displayPlan: planId,
      status: isActive ? status : 'expired',
      isTrial: planId === 'trial' && !isExpiredTrial && isActive,
      isActive,
      isPaused: !isActive,
      trialEndsAt: planId === 'trial' ? periodEnd : null,
      trialDaysLeft,
      periodEnd,
      cancelAtPeriodEnd: sub?.cancel_at_period_end ?? false,
      card: sub?.card_last4 ? { last4: sub.card_last4, brand: sub.card_brand } : null,
      entitlementPlan: entitlement.plan,
      availableModules: [...entitlement.modules],
      limitations: {
        invoiceLimit: entitlement.invoiceLimit,
        teamMembersLimit: entitlement.teamMembersLimit,
      },
    };
  }

  async current(token: string, businessId: string) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db
      .from('subscriptions')
      .select('plan, status, current_period_start, current_period_end, cancel_at_period_end, card_last4, card_brand')
      .eq('business_id', businessId)
      .maybeSingle();
    if (error) throw dbError(error);
    return data ?? { plan: 'free', status: 'active', current_period_end: null, cancel_at_period_end: false };
  }

  async startCheckout(user: AuthUser, businessId: string, dto: StartCheckoutDto) {
    const plan = PLANS[dto.plan as PlanId];
    if (!plan) throw new BadRequestException('Unknown plan.');
    if (plan.amountCents === 0) throw new BadRequestException('The free plan does not need a payment.');

    const db = this.supabase.forUser(user.accessToken);
    const { data: business } = await db
      .from('businesses').select('id, name, phone, email').eq('id', businessId).maybeSingle();
    if (!business) throw new NotFoundException('Business not found.');

    const merchantOrderId = `raqimo-${businessId.slice(0, 8)}-${plan.id}-${Date.now()}`;
    const [firstName, ...rest] = (business.name ?? 'Business').split(' ');

    const intention = await this.paymob.createIntention({
      amountCents: plan.amountCents,
      currency: 'EGP',
      merchantOrderId,
      billing: {
        firstName: firstName || 'Business',
        lastName: rest.join(' ') || 'Owner',
        email: business.email || user.email || 'billing@raqimo.app',
        phone: business.phone || '+201000000000',
      },
      // Echoed back on the callback so the webhook knows what was bought.
      extras: { business_id: businessId, plan: plan.id, user_id: user.id },
    });

    // C2/M3: the callback is matched on Paymob's HMAC-signed order id, so a checkout without one is unverifiable.
    if (!intention.orderId) {
      this.logger.error('Paymob intention returned no order id; refusing an unverifiable checkout.');
      throw new ServiceUnavailableException({ error: 'checkout_unverifiable', message: 'Checkout is temporarily unavailable. Please try again later.' });
    }

    // Recorded before redirect so an abandoned checkout is still traceable.
    await this.supabase.admin().from('payment_transactions').insert({
      business_id: businessId,
      provider: 'paymob',
      intention_id: intention.intentionId,
      order_id: merchantOrderId,
      amount_cents: plan.amountCents,
      currency: 'EGP',
      status: 'pending',
      raw: { plan: plan.id, initiated_by: user.id, paymob_order_id: String(intention.orderId) },
    });

    return {
      checkoutUrl: intention.checkoutUrl,
      clientSecret: intention.clientSecret,
      merchantOrderId,
      plan: plan.id,
      amountEgp: plan.amountCents / 100,
    };
  }

  /**
   * Called only from the HMAC-verified webhook. Uses the service role because
   * there is no user session on an inbound callback — which is exactly why the
   * signature check upstream is not optional.
   */
  async applyCallback(payload: any) {
    const admin = this.supabase.admin();

    const obj = payload?.obj ?? payload;
    const success = obj?.success === true || obj?.success === 'true';
    const transactionId = String(obj?.id ?? '');
    const orderId = String(obj?.order?.id ?? '');
    const merchantOrderId = String(obj?.order?.merchant_order_id ?? '');
    // HMAC-signed amount — the one field in the callback we can trust not to be forged.
    const signedAmountCents = Number(obj?.amount_cents ?? 0);

    if (!transactionId) {
      this.logger.warn('Paymob callback carried no transaction id; ignoring.');
      return { handled: false, reason: 'no_transaction_id' };
    }

    // C2/M3: route and match ONLY on obj.order.id (HMAC-signed). merchant_order_id is not in the HMAC
    // string, so a replayed transaction with an edited merchant_order_id must not pick the target.
    if (!orderId) {
      this.logger.warn(`Paymob callback ${transactionId} carried no order id; ignoring.`);
      return { handled: false, reason: 'no_order_id' };
    }
    // Customer-invoice links (POST /payments/links) live in their own table, keyed by the same signed id;
    // they never touch subscriptions or payment_transactions.
    if (this.paymentLinks && await this.paymentLinks.ownsOrder(orderId)) {
      return this.paymentLinks.applyInvoiceCallback(obj, merchantOrderId);
    }

    // Idempotent / replay-safe: a transaction already recorded as successful must
    // never extend a subscription again, however many times Paymob retries. The
    // (provider, transaction_id) unique constraint backs the upserts below.
    const { data: existing } = await admin
      .from('payment_transactions')
      .select('id, status')
      .eq('provider', 'paymob')
      .eq('transaction_id', transactionId)
      .maybeSingle();

    if (existing && existing.status === 'success') {
      return { handled: true, idempotent: true };
    }

    // S1 fix: trust ONLY the server-stored pending row we wrote at checkout
    // (keyed by our special_reference / merchant_order_id), never the
    // HMAC-unprotected `extras`. Plan, business and the expected price all come
    // from what WE recorded — not from the callback body an attacker could edit.
    // The pending row stores Paymob's order id from checkout (raw.paymob_order_id); checkouts started
    // before that was stored no longer match and are refused below (logged for the owner to reconcile).
    let pending: { business_id: string; amount_cents: number; raw: any; order_id: string } | null = null;
    {
      const { data } = await admin
        .from('payment_transactions')
        .select('business_id, amount_cents, raw, order_id')
        .eq('provider', 'paymob')
        .eq('raw->>paymob_order_id', orderId)
        .eq('status', 'pending')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      pending = (data as any) ?? null;
    }

    const businessId = pending?.business_id ?? null;
    const planId = (pending?.raw?.plan ?? null) as PlanId | null;
    const plan = planId ? PLANS[planId] : undefined;

    if (!businessId || !plan) {
      // No matching pending checkout → we cannot trust what was bought or by
      // whom, so we refuse to activate. Returning handled (not throwing) stops a
      // forged/unmatchable callback from being retried forever.
      this.logger.error(
        `Paymob callback ${transactionId} has no matching pending checkout (Paymob order ${orderId}); not activating.`,
      );
      return { handled: false, reason: 'no_pending_match' };
    }

    // The amount is HMAC-signed, so a success whose charged amount does not equal
    // the checked-out plan's price is either tampering or a config error — record
    // it as failed and never activate (this is what blocks a cheap payment
    // unlocking an expensive plan).
    const amountMatches = signedAmountCents === plan.amountCents;
    const effectiveStatus = success && amountMatches ? 'success' : 'failed';

    const { error: txError } = await admin.from('payment_transactions').upsert(
      {
        business_id: businessId,
        provider: 'paymob',
        transaction_id: transactionId,
        // OUR stored checkout reference (checkoutStatus reads it), never the callback's unsigned one.
        order_id: pending!.order_id,
        amount_cents: signedAmountCents,
        currency: obj?.currency ?? 'EGP',
        status: effectiveStatus,
        is_refunded: obj?.is_refunded === true,
        raw: payload,
      },
      { onConflict: 'provider,transaction_id' },
    );

    // Never swallow this. If the write failed we must NOT return 200 — the
    // customer's card has been charged and the only thing that can still put
    // that right is Paymob retrying the callback. Reporting success here is
    // how a paying customer ends up with no subscription and no record.
    if (txError) {
      this.logger.error(`Failed to record Paymob transaction ${transactionId}: ${txError.message}`);
      throw new InternalServerErrorException('Could not record the transaction.');
    }

    // Delivery log for Settings → Webhooks. Best effort: never fails the callback.
    await admin.from('business_events').insert({
      business_id: businessId, entity_type: 'webhook', kind: 'paymob.transaction', actor_user_id: null,
      data: { status: effectiveStatus, amount_cents: signedAmountCents, plan: planId, transaction_id: String(transactionId) },
    }).then(({ error }) => { if (error) this.logger.warn(`webhook log failed: ${error.code}`); });

    if (success && !amountMatches) {
      this.logger.error(
        `Paymob callback ${transactionId}: charged ${signedAmountCents} ≠ plan ${planId} price ${plan.amountCents}; refusing to activate.`,
      );
      return { handled: true, paid: false, reason: 'amount_mismatch' };
    }

    if (!success) return { handled: true, paid: false };

    const now = new Date();
    const periodEnd = new Date(now);
    periodEnd.setMonth(periodEnd.getMonth() + 1);

    const { error: subError } = await admin.from('subscriptions').upsert(
      {
        business_id: businessId,
        plan: plan.id,
        status: 'active',
        provider: 'paymob',
        // Present only if the customer agreed to save the card. Renewal
        // charges are not attempted without it.
        card_token: obj?.source_data?.token ?? null,
        card_last4: obj?.source_data?.pan ?? null,
        card_brand: obj?.source_data?.sub_type ?? null,
        current_period_start: now.toISOString(),
        current_period_end: periodEnd.toISOString(),
        cancel_at_period_end: false,
      },
      { onConflict: 'business_id' },
    );

    if (subError) {
      this.logger.error(`Payment ${transactionId} succeeded but the subscription did not activate: ${subError.message}`);
      throw new InternalServerErrorException('Could not activate the subscription.');
    }

    this.logger.log(`Subscription activated for business ${businessId} on plan ${plan.id}.`);

    // Best-effort confirmation email (never blocks the webhook response).
    void (async () => {
      try {
        const { data: biz } = await admin.from('businesses').select('name, email, owner_id').eq('id', businessId).maybeSingle();
        const ownerId = (biz as any)?.owner_id as string | null;
        // The owner's sign-in address first: businesses.email is optional and
        // often empty, which silently dropped this receipt.
        let toEmail: string | null = null;
        if (ownerId) {
          const { data: u } = await admin.auth.admin.getUserById(ownerId);
          toEmail = u?.user?.email ?? null;
        }
        toEmail = toEmail || ((biz as any)?.email as string | null) || null;
        if (ownerId) {
          await this.notifications.sendToUser(ownerId, {
            titleEn: `${plan.nameEn} plan is active`,
            titleAr: `خطة ${plan.nameAr} مفعّلة`,
            bodyEn: `Payment of ${plan.amountCents / 100} EGP received. Renews on ${periodEnd.toISOString().slice(0, 10)}.`,
            bodyAr: `تم استلام ${plan.amountCents / 100} جنيه. التجديد في ${periodEnd.toISOString().slice(0, 10)}.`,
          }, { type: 'subscription_activated', route: 'billing' }, businessId).catch(() => undefined);
        }
        if (toEmail) {
          const tpl = subscriptionConfirmEmail({
            businessName: (biz as any)?.name ?? 'your business',
            planNameEn: plan.nameEn,
            planNameAr: plan.nameAr,
            amountEgp: plan.amountCents / 100,
            periodStart: now.toISOString(),
            periodEnd: periodEnd.toISOString(),
            reference: merchantOrderId || transactionId,
            card: obj?.source_data?.pan ? { brand: obj?.source_data?.sub_type ?? null, last4: String(obj.source_data.pan) } : null,
            appUrl: this.env.APP_URL,
          });
          await this.email.send({ to: toEmail, subject: tpl.subject, html: tpl.html });
        }
      } catch { /* non-critical */ }
    })();

    return { handled: true, paid: true, plan: plan.id, periodEnd: periodEnd.toISOString() };
  }

  /**
   * Where a checkout stands, for the "payment received?" screen after Paymob
   * sends the buyer back. Read under the caller's RLS. Only the webhook (HMAC
   * checked) ever marks a payment paid — this just reports what it recorded.
   */
  async checkoutStatus(token: string, businessId: string, merchantOrderId: string) {
    if (!/^raqimo-[0-9a-f]{8}-(starter|pro|business)-\d{10,16}$/.test(merchantOrderId)) {
      throw new BadRequestException('Unknown checkout.');
    }
    const { data, error } = await this.supabase.forUser(token).from('payment_transactions')
      .select('status, amount_cents, raw, created_at')
      .eq('business_id', businessId).eq('provider', 'paymob').eq('order_id', merchantOrderId);
    if (error) throw dbError(error);
    const rows = data ?? [];
    if (!rows.length) throw new NotFoundException('Unknown checkout.');
    const planId = merchantOrderId.split('-')[2] as PlanId;
    const status = rows.some((r) => r.status === 'success') ? 'paid'
      : rows.some((r) => r.status === 'failed') ? 'failed' : 'pending';
    return { merchantOrderId, plan: planId, amountEgp: PLANS[planId].amountCents / 100, status };
  }

  /** Recent subscription payments (paid and failed) for the billing page. */
  async payments(token: string, businessId: string) {
    const { data, error } = await this.supabase.forUser(token).from('payment_transactions')
      .select('id, order_id, amount_cents, currency, status, is_refunded, created_at')
      .eq('business_id', businessId).eq('provider', 'paymob').in('status', ['success', 'failed'])
      .order('created_at', { ascending: false }).limit(12);
    if (error) throw dbError(error);
    return (data ?? []).map((r) => {
      const planId = String(r.order_id ?? '').split('-')[2] as PlanId;
      const plan = PLANS[planId];
      return {
        id: r.id, reference: r.order_id, plan: plan ? planId : null,
        planNameEn: plan?.nameEn ?? null, planNameAr: plan?.nameAr ?? null,
        amountEgp: Number(r.amount_cents ?? 0) / 100, currency: r.currency ?? 'EGP',
        status: r.is_refunded ? 'refunded' : r.status, createdAt: r.created_at,
      };
    });
  }

  async cancel(token: string, businessId: string) {
    // Subscriptions are read-only to users (otherwise an owner could grant
    // themselves a plan). Cancelling goes through an RPC that checks the
    // caller is the owner/admin and only flips cancel_at_period_end.
    const { data, error } = await this.supabase.forUser(token)
      .rpc('request_subscription_cancel', { p_business_id: businessId });
    if (error) {
      if (error.code === 'P0002') throw new NotFoundException('There is no paid subscription to cancel.');
      throw dbError(error);
    }
    return data;
  }
}

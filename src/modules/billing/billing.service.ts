import { BadRequestException, Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { PaymobService } from './paymob.service';
import { AuthUser } from '../../common/decorators/current-user.decorator';
import { StartCheckoutDto } from './billing.dto';
import { dbError } from '../../common/db/db-error';

/** Prices in piastres. One place, so a price never disagrees with itself. */
export const PLANS = {
  free:     { id: 'free',     nameEn: 'Free',     nameAr: 'مجاني',  amountCents: 0,     invoiceLimit: 10 },
  pro:      { id: 'pro',      nameEn: 'Pro',      nameAr: 'برو',    amountCents: 29900, invoiceLimit: null },
  business: { id: 'business', nameEn: 'Business', nameAr: 'أعمال',  amountCents: 69900, invoiceLimit: null },
} as const;

export type PlanId = keyof typeof PLANS;

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);

  constructor(
    private readonly supabase: SupabaseService,
    private readonly paymob: PaymobService,
  ) {}

  plans() {
    return Object.values(PLANS).map((p) => ({
      ...p,
      priceEgp: p.amountCents / 100,
      cardPaymentsAvailable: this.paymob.enabled,
    }));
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

    // Recorded before redirect so an abandoned checkout is still traceable.
    await this.supabase.admin().from('payment_transactions').insert({
      business_id: businessId,
      provider: 'paymob',
      intention_id: intention.intentionId,
      order_id: merchantOrderId,
      amount_cents: plan.amountCents,
      currency: 'EGP',
      status: 'pending',
      raw: { plan: plan.id, initiated_by: user.id },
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
    let pending: { business_id: string; amount_cents: number; raw: any } | null = null;
    if (merchantOrderId) {
      const { data } = await admin
        .from('payment_transactions')
        .select('business_id, amount_cents, raw')
        .eq('provider', 'paymob')
        .eq('order_id', merchantOrderId)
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
        `Paymob callback ${transactionId} has no matching pending checkout (merchant_order_id=${merchantOrderId}); not activating.`,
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
        order_id: merchantOrderId || orderId,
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
    return { handled: true, paid: true, plan: plan.id, periodEnd: periodEnd.toISOString() };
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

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
    const amountCents = Number(obj?.amount_cents ?? 0);
    const extras = obj?.payment_key_claims?.extra ?? obj?.order?.extras ?? {};
    const businessId = extras?.business_id;
    const planId = (extras?.plan ?? 'pro') as PlanId;

    if (!businessId) {
      this.logger.warn(`Paymob callback ${transactionId} carried no business_id; ignoring.`);
      return { handled: false, reason: 'no_business_id' };
    }

    // Idempotent: Paymob retries, and a retry must not extend a subscription twice.
    const { data: existing } = await admin
      .from('payment_transactions')
      .select('id, status')
      .eq('provider', 'paymob')
      .eq('transaction_id', transactionId)
      .maybeSingle();

    if (existing && existing.status === 'success') {
      return { handled: true, idempotent: true };
    }

    const { error: txError } = await admin.from('payment_transactions').upsert(
      {
        business_id: businessId,
        provider: 'paymob',
        transaction_id: transactionId,
        order_id: merchantOrderId || orderId,
        amount_cents: amountCents,
        currency: obj?.currency ?? 'EGP',
        status: success ? 'success' : 'failed',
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

    if (!success) return { handled: true, paid: false };

    const now = new Date();
    const periodEnd = new Date(now);
    periodEnd.setMonth(periodEnd.getMonth() + 1);

    const { error: subError } = await admin.from('subscriptions').upsert(
      {
        business_id: businessId,
        plan: planId,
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

    this.logger.log(`Subscription activated for business ${businessId} on plan ${planId}.`);
    return { handled: true, paid: true, plan: planId, periodEnd: periodEnd.toISOString() };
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

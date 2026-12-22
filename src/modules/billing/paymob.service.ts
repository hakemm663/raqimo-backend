import {
  BadRequestException, Injectable, Logger, ServiceUnavailableException, UnauthorizedException,
} from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { loadEnv } from '../../config/env';

/**
 * Paymob (Egypt) — card payments for Raqimo subscriptions.
 *
 * Flow, per Paymob's Intention API:
 *   1. server creates an intention          → returns a client_secret
 *   2. client opens Unified Checkout with that secret
 *   3. customer pays on Paymob's page (card data never touches our servers)
 *   4. Paymob POSTs a transaction callback   → we verify the HMAC and act
 *
 * VERIFY BEFORE GOING LIVE
 * ------------------------
 * The intention path and the HMAC field order below are the documented
 * values, but they are the two things Paymob has changed between versions.
 * They are configurable for that reason. Confirm both against the
 * integration guide in YOUR Paymob dashboard, then test against a real
 * transaction in test mode before switching PAYMOB_ENABLED on in production.
 */
@Injectable()
export class PaymobService {
  private readonly logger = new Logger(PaymobService.name);
  private readonly env = loadEnv();

  get enabled(): boolean { return this.env.PAYMOB_ENABLED; }

  /** The Unified Checkout URL prefix for OUR public key — a stored link must start with it to be reused. */
  get checkoutPrefix(): string {
    return `${this.env.PAYMOB_BASE_URL}${this.env.PAYMOB_CHECKOUT_PATH}?publicKey=${encodeURIComponent(this.env.PAYMOB_PUBLIC_KEY ?? '')}&`;
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      // Operator hint goes to the log; the user gets a message they can act on.
      this.logger.warn('Checkout refused: PAYMOB_ENABLED is false (needs a verified Paymob merchant account + keys).');
      throw new ServiceUnavailableException(
        'Card payments are not available yet. Please contact Raqimo support to subscribe.',
      );
    }
  }

  /**
   * Creates a payment intention. Amount is in piastres (EGP * 100) because
   * Paymob works in minor units — passing pounds here charges 1/100th.
   */
  async createIntention(params: {
    amountCents: number;
    currency: string;
    merchantOrderId: string;
    billing: { firstName: string; lastName: string; email: string; phone: string };
    extras?: Record<string, unknown>;
  }): Promise<{ clientSecret: string; intentionId: string; checkoutUrl: string; orderId: string | null }> {
    this.assertEnabled();

    if (!Number.isInteger(params.amountCents) || params.amountCents <= 0) {
      throw new BadRequestException('Amount must be a positive whole number of piastres.');
    }

    const body = {
      amount: params.amountCents,
      currency: params.currency,
      payment_methods: [Number(this.env.PAYMOB_CARD_INTEGRATION_ID)],
      special_reference: params.merchantOrderId,
      billing_data: {
        first_name: params.billing.firstName,
        last_name: params.billing.lastName,
        email: params.billing.email,
        phone_number: params.billing.phone,
        // Paymob rejects empty strings on these; NA is its documented filler.
        apartment: 'NA', floor: 'NA', street: 'NA', building: 'NA',
        shipping_method: 'NA', postal_code: 'NA', city: 'NA', country: 'EG', state: 'NA',
      },
      extras: params.extras ?? {},
      ...(this.env.PAYMOB_REDIRECT_URL
        ? { redirection_url: new URL(this.env.PAYMOB_REDIRECT_URL, this.env.APP_URL).toString() }
        : {}),
      ...(this.env.PAYMOB_NOTIFICATION_URL ? { notification_url: this.env.PAYMOB_NOTIFICATION_URL } : {}),
    };

    const url = `${this.env.PAYMOB_BASE_URL}${this.env.PAYMOB_INTENTION_PATH}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Token ${this.env.PAYMOB_SECRET_KEY}`,
      },
      body: JSON.stringify(body),
    });

    const text = await res.text();
    if (!res.ok) {
      this.logger.error(`Paymob intention failed ${res.status}: ${text.slice(0, 500)}`);
      // A 4xx from Paymob is our configuration (wrong integration id / key),
      // not something the user can fix by retrying.
      // Q1: a stable error code so QA / support can tell Paymob being busy from our config being wrong
      // (e.g. 404 "Integration ID/Name does not exist": PAYMOB_CARD_INTEGRATION_ID is not on this key's account).
      throw new ServiceUnavailableException(res.status >= 500
        ? { error: 'paymob_busy', message: 'The card payment service is busy. Please try again in a moment.' }
        : { error: 'paymob_config', message: 'Card payments are temporarily unavailable. Please try again later or contact Raqimo support.' });
    }

    let json: any;
    try { json = JSON.parse(text); } catch {
      throw new ServiceUnavailableException('Paymob returned an unreadable response.');
    }

    const clientSecret = json.client_secret;
    if (!clientSecret) {
      this.logger.error(`Paymob response had no client_secret: ${text.slice(0, 500)}`);
      throw new ServiceUnavailableException('Paymob did not return a client secret.');
    }

    const checkoutUrl =
      `${this.env.PAYMOB_BASE_URL}${this.env.PAYMOB_CHECKOUT_PATH}` +
      `?publicKey=${encodeURIComponent(this.env.PAYMOB_PUBLIC_KEY!)}` +
      `&clientSecret=${encodeURIComponent(clientSecret)}`;

    // Paymob's own order id for this intention. The transaction callback signs `order.id` (HMAC field),
    // unlike merchant_order_id, so this is what a callback must be matched on.
    const rawOrder = json.intention_order_id ?? json.payment_keys?.[0]?.order_id ?? null;
    const orderId = rawOrder != null && String(rawOrder).trim() ? String(rawOrder) : null;
    return { clientSecret, intentionId: String(json.id ?? json.intention_id ?? ''), checkoutUrl, orderId };
  }

  /**
   * Fields Paymob concatenates, in this exact order, before HMAC-SHA512.
   * Order matters — one field out of place and every callback is rejected.
   */
  private static readonly HMAC_FIELDS = [
    'amount_cents', 'created_at', 'currency', 'error_occured', 'has_parent_transaction',
    'id', 'integration_id', 'is_3d_secure', 'is_auth', 'is_capture', 'is_refunded',
    'is_standalone_payment', 'is_voided', 'order.id', 'owner', 'pending',
    'source_data.pan', 'source_data.sub_type', 'source_data.type', 'success',
  ];

  private static pick(obj: any, path: string): string {
    const value = path.split('.').reduce<any>((acc, key) => (acc == null ? acc : acc[key]), obj);
    if (value === true) return 'true';
    if (value === false) return 'false';
    return value == null ? '' : String(value);
  }

  /**
   * Rejects any callback not signed by Paymob. Without this, anyone who
   * discovers the webhook URL can mark their own subscription paid.
   */
  verifyCallback(payload: any, receivedHmac: string): void {
    this.assertEnabled();
    if (!receivedHmac) throw new UnauthorizedException('Missing HMAC.');

    const concatenated = PaymobService.HMAC_FIELDS
      .map((f) => PaymobService.pick(payload, f))
      .join('');

    const expected = createHmac('sha512', this.env.PAYMOB_HMAC_SECRET!)
      .update(concatenated)
      .digest('hex');

    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(String(receivedHmac).toLowerCase(), 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      this.logger.warn('Rejected a Paymob callback with an invalid HMAC.');
      throw new UnauthorizedException('Invalid signature.');
    }
  }
}

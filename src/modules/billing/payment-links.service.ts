import {
  BadRequestException, ConflictException, Injectable, Logger, NotFoundException, ServiceUnavailableException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { SupabaseService } from '../../supabase/supabase.service';
import { AuditService } from '../../common/audit/audit.service';
import { dbError } from '../../common/db/db-error';
import { NotificationsService } from '../notifications/notifications.service';
import { AutomationService } from '../lifecycle/automation.service';
import { loadEnv } from '../../config/env';
import { PaymobService } from './paymob.service';

/** merchant_order_id prefix for invoice links — never collides with subscription checkouts ("raqimo-…"). */
/** Open or dead-end links a new link replaces (M1: 'failed' too). */
const SUPERSEDED_STATUSES = ['created', 'sent', 'failed'];
/** A signed successful callback marks these paid: the card was charged whatever we thought of the link. */
const PAYABLE_STATUSES = ['created', 'sent', 'failed', 'cancelled', 'expired'];
const truthy = (v: unknown) => v === true || v === 'true';

export const INVOICE_ORDER_PREFIX = 'rqinv-';
/** Paymob test-mode secret keys carry "_test_" (egy_sk_test_…); live keys carry "_live_". */
export function paymobMode(secretKey: string | undefined): 'test' | 'live' | 'unknown' {
  if (!secretKey) return 'unknown';
  if (/_test_/.test(secretKey)) return 'test';
  if (/_live_/.test(secretKey)) return 'live';
  return 'unknown';
}
/** A link older than this is not reused (the customer gets a fresh checkout). */
const LINK_TTL_MS = 24 * 3600_000;
const OPEN_STATUSES = ['sent', 'partial', 'overdue'];

const NOT_READY = 'Payment links are not available yet on this server (database update pending).';

/**
 * Paymob checkout links for a business's own customer invoices (POST /payments/links).
 *
 * THIS PHASE IS TEST MODE ONLY: links are refused unless PAYMOB_ENABLED and the configured
 * key is a Paymob TEST key. The Paymob merchant here is Raqimo's own account, so a live link
 * would collect a business's customer money into Raqimo's account — live mode needs
 * per-business merchant credentials first (open item, see the A5 report).
 *
 * Amount, currency and customer come from the invoice row (read under the caller's RLS),
 * never from the request or the model. One open link per invoice (idempotent).
 */
@Injectable()
export class PaymentLinksService {
  private readonly log = new Logger('PaymentLinks');
  private readonly env = loadEnv();

  constructor(
    private readonly supabase: SupabaseService,
    private readonly paymob: PaymobService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly moduleRef: ModuleRef,
  ) {}

  get mode() { return paymobMode(this.env.PAYMOB_SECRET_KEY); }

  private assertTestMode() {
    if (!this.paymob.enabled) {
      throw new ServiceUnavailableException({ error: 'payments_disabled', message: 'Card payment links are not switched on for Raqimo yet.' });
    }
    if (this.mode !== 'test') {
      this.log.warn('Payment link refused: Paymob key is not a TEST key (invoice links are test-mode only this phase).');
      throw new ServiceUnavailableException({ error: 'payment_links_test_only', message: 'Card payment links are in testing and not available for real payments yet.' });
    }
  }

  async create(token: string, userId: string, businessId: string, opts: { invoiceId?: string; dealId?: string }) {
    if (!opts.invoiceId && !opts.dealId) throw new BadRequestException('Send invoiceId or dealId.');
    this.assertTestMode();
    const db = this.supabase.forUser(token);

    let q = db.from('invoices')
      .select('id, invoice_number, status, currency, total, amount_paid, customer_id, deal_id, customer:customers(id, name, email, phone)')
      .eq('business_id', businessId);
    q = opts.invoiceId ? q.eq('id', opts.invoiceId) : q.eq('deal_id', opts.dealId!).in('status', OPEN_STATUSES).order('created_at', { ascending: false }).limit(1);
    const { data: inv, error } = await q.maybeSingle();
    if (error) throw dbError(error);
    if (!inv) throw new NotFoundException(opts.invoiceId ? 'Invoice not found.' : 'This deal has no open invoice yet. Create the invoice first.');
    if (inv.status === 'draft') throw new BadRequestException({ error: 'invoice_draft', message: 'Issue the invoice before sending a payment link.' });
    if (inv.status === 'void') throw new ConflictException({ error: 'invoice_void', message: 'This invoice is void.' });
    const outstanding = Math.round((Number(inv.total ?? 0) - Number(inv.amount_paid ?? 0)) * 100);
    if (inv.status === 'paid' || outstanding <= 0) throw new ConflictException({ error: 'invoice_paid', message: 'This invoice is already paid.' });
    if (inv.currency !== 'EGP') throw new BadRequestException({ error: 'currency_not_supported', message: 'Card payment links support EGP invoices only.' });

    // payment_links rows are written ONLY here, with the service role, after the JWT-scoped invoice read
    // above proved the caller may see this invoice (and the guard proved the role). A row a user planted
    // through PostgREST is never reused: reuse needs OUR checkout prefix and Paymob's order id.
    const admin = this.supabase.admin();
    const { data: existing, error: exErr } = await admin.from('payment_links')
      .select('id, url, amount_cents, status, created_at, expires_at, provider_ref, provider_order_id')
      .eq('business_id', businessId).eq('invoice_id', inv.id).in('status', ['created', 'sent'])
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (exErr) {
      if (['42P01', 'PGRST205'].includes(exErr.code ?? '')) throw new ServiceUnavailableException({ error: 'feature_unavailable', message: NOT_READY });
      throw dbError(exErr);
    }
    if (existing?.url && existing.amount_cents === outstanding && existing.provider_ref && existing.provider_order_id
        && String(existing.url).startsWith(this.paymob.checkoutPrefix) && Date.parse(existing.expires_at ?? existing.created_at) > Date.now()) {
      return this.present(existing, inv, true);
    }

    const c: any = Array.isArray(inv.customer) ? inv.customer[0] : inv.customer;
    const [firstName, ...rest] = String(c?.name ?? 'Customer').trim().split(/\s+/);
    const merchantOrderId = `${INVOICE_ORDER_PREFIX}${inv.id.slice(0, 8)}-${Date.now()}`;
    const intention = await this.paymob.createIntention({
      amountCents: outstanding,
      currency: 'EGP',
      merchantOrderId,
      billing: {
        firstName: firstName || 'Customer', lastName: rest.join(' ') || 'Customer',
        // Paymob requires both; placeholders only when the customer record has none.
        email: c?.email || 'customer@raqimo.app', phone: c?.phone || '+201000000000',
      },
      // Informational only: the webhook trusts the payment_links row, never extras.
      extras: { kind: 'invoice', invoice_id: inv.id, business_id: businessId },
    });
    if (!intention.orderId || !intention.intentionId) {
      // Without Paymob's order id a callback could not be matched safely (merchant_order_id is not HMAC-signed).
      this.log.error('Paymob intention returned no order id; refusing to hand out an unverifiable link.');
      throw new ServiceUnavailableException({ error: 'payment_link_unverifiable', message: 'Card payment links are temporarily unavailable. Please try again later.' });
    }

    const expiresAt = new Date(Date.now() + LINK_TTL_MS).toISOString();
    const { data: link, error: insErr } = await admin.from('payment_links').insert({
      business_id: businessId, invoice_id: inv.id, deal_id: inv.deal_id ?? null, customer_id: inv.customer_id ?? null,
      provider: 'paymob', mode: 'test', amount_cents: outstanding, currency: 'EGP', status: 'created',
      url: intention.checkoutUrl, provider_ref: intention.intentionId, provider_order_id: intention.orderId,
      expires_at: expiresAt, created_by: userId,
    }).select('id, url, amount_cents, status, created_at, expires_at').single();
    if (insErr) throw dbError(insErr);

    // Older open links for this invoice are superseded (best effort).
    await admin.from('payment_links').update({ status: 'cancelled' })
      .eq('business_id', businessId).eq('invoice_id', inv.id).in('status', SUPERSEDED_STATUSES).neq('id', link.id)
      .then(({ error: e }) => { if (e) this.log.warn(`supersede old links failed: ${e.code}`); });

    this.audit.record({ businessId, userId, action: 'payment_link.create', entity: 'payment_links', entityId: link.id,
      details: { invoiceId: inv.id, amountCents: outstanding, mode: 'test' } });
    return this.present(link, inv, false);
  }

  private present(link: any, inv: any, reused: boolean) {
    return {
      id: link.id, url: link.url, testMode: true, kind: 'paymob_test' as const, reused,
      invoiceId: inv.id, invoiceNumber: inv.invoice_number, amount: link.amount_cents / 100, currency: 'EGP',
      status: link.status, expiresAt: link.expires_at,
    };
  }

  /** Is this signed Paymob order one of OUR invoice links? (BillingService routes on this, never on merchant_order_id.) */
  async ownsOrder(orderId: string): Promise<boolean> {
    if (!orderId) return false;
    const { data } = await this.supabase.admin().from('payment_links').select('id').eq('provider', 'paymob').eq('provider_order_id', orderId).maybeSingle();
    return !!data;
  }

  /**
   * Paymob transaction callback for an invoice link (called by BillingService.applyCallback after the
   * HMAC check, only for merchant_order_id starting with INVOICE_ORDER_PREFIX). Service role: there is
   * no user on a webhook, so every query is pinned to the business of OUR stored link row.
   *
   * Pays only when: success && !pending && !voided && !refunded, amount_cents and currency equal the
   * link's, and the link is still open. The status flip created|sent → paid is a single conditional
   * UPDATE, so a retried callback can never record the payment twice.
   */
  async applyInvoiceCallback(obj: any, merchantOrderId: string) {
    const admin = this.supabase.admin();
    const txId = String(obj?.id ?? '');
    // Match on Paymob's order id — an HMAC-signed field — never on merchant_order_id (unsigned, so a
    // replayed transaction could otherwise be pointed at another open link of the same amount).
    const rawOrder = obj?.order && typeof obj.order === 'object' ? obj.order.id : obj?.order;
    const orderId = rawOrder != null ? String(rawOrder) : '';
    if (!orderId) return { handled: false, reason: 'no_order_id' };
    const { data: link } = await admin.from('payment_links')
      .select('id, business_id, invoice_id, amount_cents, currency, status, created_by')
      .eq('provider', 'paymob').eq('provider_order_id', orderId).maybeSingle();
    if (!link) {
      this.log.error(`Paymob invoice callback ${txId}: no link for Paymob order ${orderId}; ignoring.`);
      return { handled: false, reason: 'no_link' };
    }
    const reversed = truthy(obj?.is_voided) || truthy(obj?.is_refunded);
    if (link.status === 'paid') {
      // M5: a refund / void of a paid link is money going back — never silent. The invoice payment is
      // NOT reversed automatically (a person decides); the owner is asked to reconcile.
      if (reversed) return this.reversedAfterPaid(admin, link, obj, txId);
      return { handled: true, idempotent: true };
    }

    const ok = truthy(obj?.success) && !truthy(obj?.pending) && !reversed;
    const amountOk = Number(obj?.amount_cents) === link.amount_cents && String(obj?.currency ?? 'EGP') === link.currency;
    await admin.from('business_events').insert({
      business_id: link.business_id, entity_type: 'webhook', kind: 'paymob.invoice_transaction', actor_user_id: null,
      data: { ok, amount_ok: amountOk, amount_cents: Number(obj?.amount_cents ?? 0), transaction_id: txId, invoice_id: link.invoice_id },
    }).then(({ error }) => { if (error) this.log.warn(`webhook log failed: ${error.code}`); });

    if (!ok || !amountOk) {
      if (ok && !amountOk) this.log.error(`Paymob invoice callback ${txId}: amount/currency mismatch for link ${link.id}; not paying.`);
      await admin.from('payment_links').update({ status: 'failed' }).eq('id', link.id).in('status', ['created', 'sent']);
      return { handled: true, paid: false, reason: ok ? 'amount_mismatch' : 'not_successful' };
    }

    // M1: the card was charged, so a link we had cancelled / expired / marked failed still becomes 'paid'
    // (the money trail) — the owner is told to reconcile a late payment.
    const late = link.status === 'cancelled' || link.status === 'expired';
    const { data: claimed } = await admin.from('payment_links').update({ status: 'paid', paid_at: new Date().toISOString() })
      .eq('id', link.id).eq('business_id', link.business_id).in('status', PAYABLE_STATUSES).select('id').maybeSingle();
    if (!claimed) return { handled: true, idempotent: true };

    const { data: payRow, error: payErr } = await admin.from('payments').insert({
      business_id: link.business_id, invoice_id: link.invoice_id, amount: link.amount_cents / 100, currency: link.currency,
      method: 'card', reference: `Paymob TEST ${txId}`.slice(0, 120), paid_at: new Date().toISOString(), created_by: null,
    }).select('id').maybeSingle();
    if (!payErr) await this.closeInstallments(admin, link.business_id, link.invoice_id, (payRow as any)?.id ?? null);
    if (payErr) {
      // The card was charged but the invoice could not take it (paid by hand meanwhile → overpayment).
      // The link stays 'paid' as the money trail; the owner must reconcile.
      this.log.error(`Paymob invoice ${link.invoice_id.slice(0, 8)} paid online but the payment row failed: ${payErr.code}`);
    }

    const { data: biz } = await admin.from('businesses').select('owner_id').eq('id', link.business_id).maybeSingle();
    const { data: inv } = await admin.from('invoices').select('invoice_number').eq('id', link.invoice_id).eq('business_id', link.business_id).maybeSingle();
    const ownerId = (biz as any)?.owner_id as string | undefined;
    if (ownerId) {
      const check = payErr || late;
      await this.notifications.sendToUser(ownerId, {
        titleEn: check ? 'Online payment needs your attention' : 'Invoice paid online (test)',
        titleAr: check ? 'دفعة إلكترونية تحتاج مراجعتك' : 'تم دفع الفاتورة إلكترونيًا (تجريبي)',
        bodyEn: `${inv?.invoice_number ?? 'An invoice'}: ${link.amount_cents / 100} ${link.currency} by card${payErr ? ' — could not be recorded on the invoice, please check it.' : late ? ' on an old (cancelled/expired) link — please check the invoice is not paid twice.' : '.'}`,
        bodyAr: `${inv?.invoice_number ?? 'فاتورة'}: ${link.amount_cents / 100} ${link.currency} بالبطاقة${payErr ? ' — لم تُسجّل على الفاتورة، راجعها.' : late ? ' عبر رابط قديم (ملغي/منتهي) — تأكد أن الفاتورة لم تُدفع مرتين.' : '.'}`,
      }, { type: 'payment_link_paid', route: 'invoices', invoiceId: link.invoice_id, ...(check ? { severity: 'warn' } : {}) }, link.business_id).catch(() => undefined);
    }
    const chain = payErr ? null : this.automation();
    if (chain) {
      void Promise.resolve(chain.onInvoicePaid(link.business_id, link.invoice_id, { source: 'paymob' }))
        .catch((e: unknown) => this.log.warn(`onInvoicePaid failed: ${e instanceof Error ? e.name : 'error'}`));
    }
    return { handled: true, paid: !payErr, invoiceId: link.invoice_id, ...(late ? { late: true } : {}) };
  }

  /** M4: invoice now fully paid → its open installments are closed (as payments.service payInvoice does). */
  private async closeInstallments(admin: ReturnType<SupabaseService['admin']>, businessId: string, invoiceId: string, paymentId: string | null) {
    try {
      const { data: inv } = await admin.from('invoices').select('total, amount_paid').eq('id', invoiceId).eq('business_id', businessId).maybeSingle();
      const paid = Number((inv as any)?.amount_paid), total = Number((inv as any)?.total);
      if (!Number.isFinite(paid) || !Number.isFinite(total) || paid + 0.005 < total) return;
      const { error } = await admin.from('invoice_installments').update({ status: 'paid', paid_payment_id: paymentId })
        .eq('business_id', businessId).eq('invoice_id', invoiceId).in('status', ['pending', 'overdue']);
      if (error) this.log.warn(`close installments failed: ${error.code}`);
    } catch (e) {
      this.log.warn(`close installments failed: ${e instanceof Error ? e.name : 'error'}`);
    }
  }

  /** M5: refund / void after we marked the link paid → audit row + owner reconciliation notice. */
  private async reversedAfterPaid(admin: ReturnType<SupabaseService['admin']>, link: any, obj: any, txId: string) {
    const kind = truthy(obj?.is_refunded) ? 'refund' : 'void';
    await admin.from('business_events').insert({
      business_id: link.business_id, entity_type: 'webhook', kind: `paymob.invoice_${kind}`, actor_user_id: null,
      data: { transaction_id: txId, invoice_id: link.invoice_id, link_id: link.id, amount_cents: Number(obj?.amount_cents ?? 0) },
    }).then(({ error }) => { if (error) this.log.warn(`webhook log failed: ${error.code}`); });
    const { data: biz } = await admin.from('businesses').select('owner_id').eq('id', link.business_id).maybeSingle();
    const ownerId = (biz as any)?.owner_id as string | undefined;
    if (ownerId) {
      const amount = `${link.amount_cents / 100} ${link.currency}`;
      await this.notifications.sendToUser(ownerId, {
        titleEn: `Card payment ${kind === 'refund' ? 'refunded' : 'voided'}`, titleAr: kind === 'refund' ? 'تم استرداد دفعة بالبطاقة' : 'تم إلغاء دفعة بالبطاقة',
        bodyEn: `${amount} on an invoice paid online was ${kind === 'refund' ? 'refunded' : 'voided'} by Paymob. Check the invoice and adjust its payment.`,
        bodyAr: `${amount} على فاتورة مدفوعة إلكترونيًا تم ${kind === 'refund' ? 'استردادها' : 'إلغاؤها'} من Paymob. راجع الفاتورة وعدّل الدفعة.`,
      }, { type: 'needs_attention', route: 'invoices', invoiceId: link.invoice_id, severity: 'warn' }, link.business_id).catch(() => undefined);
    }
    return { handled: true, paid: true, reversed: kind };
  }

  /** A6's chain, when its module is wired (the jobs sweep is the backstop otherwise). */
  private automation(): AutomationService | null {
    try { return this.moduleRef.get(AutomationService, { strict: false }); } catch { return null; }
  }
}

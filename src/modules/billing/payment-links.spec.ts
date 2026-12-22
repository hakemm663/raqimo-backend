let ENV: Record<string, unknown> = {};
jest.mock('../../config/env', () => ({ loadEnv: () => ENV }));

import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { INVOICE_ORDER_PREFIX, PaymentLinksService, paymobMode } from './payment-links.service';
import { BillingService } from './billing.service';
import { PaymobService } from './paymob.service';
import { AutomationService } from '../lifecycle/automation.service';

const B = '7031393b-e9f7-4512-9d3e-35ba4f8f9cd9';
const INV = '11111111-2222-4333-8444-555555555555';
type Op = { table: string; method: string; args: any[]; filters: [string, string, any][] };

function db(answer: (o: Op) => any) {
  const ops: Op[] = [];
  const client: any = {
    from(table: string) {
      const o: Op = { table, method: 'select', args: [], filters: [] };
      ops.push(o);
      const q: any = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') return (res: any, rej: any) => Promise.resolve(answer(o)).then(res, rej);
          if (prop === 'single' || prop === 'maybeSingle') return () => Promise.resolve(answer(o));
          return (...args: any[]) => {
            if (['insert', 'update', 'upsert', 'delete'].includes(prop)) { o.method = prop; o.args = args; }
            else if (['eq', 'neq', 'in'].includes(prop)) o.filters.push([prop, args[0], args[1]]);
            return q;
          };
        },
      });
      return q;
    },
  };
  return { client, ops };
}

const openInvoice = { id: INV, invoice_number: 'INV-0007', status: 'sent', currency: 'EGP', total: 1199, amount_paid: 0, customer_id: 'c1', deal_id: null, customer: { id: 'c1', name: 'Mona Adel', email: 'mona@raqimo.test', phone: '+201111111111' } };

function make(opts: { enabled?: boolean; key?: string; invoice?: any; existing?: any; link?: any; claimed?: boolean; payErr?: any; automation?: any; noOrderId?: boolean; invoiceTotals?: { total: number; amount_paid: number } } = {}) {
  ENV = { PAYMOB_ENABLED: opts.enabled ?? true, PAYMOB_SECRET_KEY: opts.key ?? 'egy_sk_test_abc' };
  const user = db((o) => {
    if (o.table === 'invoices') return { data: opts.invoice === undefined ? openInvoice : opts.invoice, error: null };
    return { data: null, error: null };
  });
  const admin = db((o) => {
    if (o.table === 'payment_links' && o.method === 'select') return { data: (opts.link ?? opts.existing) ?? null, error: null };
    if (o.table === 'payment_links' && o.method === 'insert') return { data: { id: 'pl1', url: o.args[0].url, amount_cents: o.args[0].amount_cents, status: 'created', created_at: new Date().toISOString(), expires_at: o.args[0].expires_at }, error: null };
    if (o.table === 'payment_links' && o.method === 'update' && o.args[0].status === 'paid') return { data: opts.claimed === false ? null : { id: 'pl1' }, error: null };
    if (o.table === 'payments' && o.method === 'insert') return { data: null, error: opts.payErr ?? null };
    if (o.table === 'businesses') return { data: { owner_id: 'owner-1' }, error: null };
    if (o.table === 'invoices') return { data: { invoice_number: 'INV-0007', ...(opts.invoiceTotals ?? {}) }, error: null };
    return { data: null, error: null };
  });
  const paymob = {
    enabled: opts.enabled ?? true,
    checkoutPrefix: 'https://accept.paymob.com/unifiedcheckout/?publicKey=pk&',
    createIntention: jest.fn().mockResolvedValue({ clientSecret: 'cs', intentionId: 'pi_test_1', orderId: opts.noOrderId ? null : '424242', checkoutUrl: 'https://accept.paymob.com/unifiedcheckout/?publicKey=pk&clientSecret=cs' }),
  };
  const notifications = { sendToUser: jest.fn().mockResolvedValue(undefined) };
  const audit = { record: jest.fn() };
  const moduleRef = { get: jest.fn((cls: any) => { if (cls === AutomationService && opts.automation) return opts.automation; throw new Error('not provided'); }) };
  const svc = new PaymentLinksService({ forUser: () => user.client, admin: () => admin.client } as any, paymob as any, audit as any, notifications as any, moduleRef as any);
  return { svc, user, admin, paymob, notifications, audit };
}

describe('paymobMode', () => {
  it('reads the key prefix', () => {
    expect(paymobMode('egy_sk_test_x')).toBe('test');
    expect(paymobMode('egy_sk_live_x')).toBe('live');
    expect(paymobMode('whatever')).toBe('unknown');
    expect(paymobMode(undefined)).toBe('unknown');
  });
});

describe('POST /payments/links — PaymentLinksService.create', () => {
  it('refuses unless Paymob is enabled AND in test mode', async () => {
    await expect(make({ enabled: false }).svc.create('t', 'u', B, { invoiceId: INV })).rejects.toBeInstanceOf(ServiceUnavailableException);
    const live = make({ key: 'egy_sk_live_real' });
    await expect(live.svc.create('t', 'u', B, { invoiceId: INV })).rejects.toMatchObject({ response: { error: 'payment_links_test_only' } });
    expect(live.paymob.createIntention).not.toHaveBeenCalled();
    await expect(make({ key: 'unknownkey' }).svc.create('t', 'u', B, { invoiceId: INV })).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('takes amount, currency and customer from the invoice (never the request)', async () => {
    const { svc, paymob, user, admin, audit } = make({ invoice: { ...openInvoice, total: 1199, amount_paid: 199 } });
    const r = await svc.create('t', 'u', B, { invoiceId: INV });
    expect(paymob.createIntention).toHaveBeenCalledWith(expect.objectContaining({
      amountCents: 100000, currency: 'EGP', merchantOrderId: expect.stringMatching(new RegExp(`^${INVOICE_ORDER_PREFIX}11111111-\\d+$`)),
      billing: expect.objectContaining({ firstName: 'Mona', lastName: 'Adel', email: 'mona@raqimo.test' }),
    }));
    const inv = user.ops.find((o) => o.table === 'invoices')!;
    expect(inv.filters).toEqual(expect.arrayContaining([['eq', 'business_id', B], ['eq', 'id', INV]]));
    // Written with the service role only (users cannot plant links), keyed by Paymob's signed order id.
    expect(user.ops.some((o) => o.table === 'payment_links')).toBe(false);
    const ins = admin.ops.find((o) => o.table === 'payment_links' && o.method === 'insert')!;
    expect(ins.args[0]).toMatchObject({ business_id: B, invoice_id: INV, mode: 'test', amount_cents: 100000, currency: 'EGP', provider_ref: 'pi_test_1', provider_order_id: '424242', status: 'created', created_by: 'u' });
    expect(r).toMatchObject({ testMode: true, kind: 'paymob_test', invoiceId: INV, amount: 1000, currency: 'EGP', reused: false });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'payment_link.create' }));
  });

  it('refuses draft, void, paid and non-EGP invoices', async () => {
    await expect(make({ invoice: { ...openInvoice, status: 'draft' } }).svc.create('t', 'u', B, { invoiceId: INV })).rejects.toBeInstanceOf(BadRequestException);
    await expect(make({ invoice: { ...openInvoice, status: 'void' } }).svc.create('t', 'u', B, { invoiceId: INV })).rejects.toBeInstanceOf(ConflictException);
    await expect(make({ invoice: { ...openInvoice, amount_paid: 1199 } }).svc.create('t', 'u', B, { invoiceId: INV })).rejects.toBeInstanceOf(ConflictException);
    await expect(make({ invoice: { ...openInvoice, currency: 'USD' } }).svc.create('t', 'u', B, { invoiceId: INV })).rejects.toBeInstanceOf(BadRequestException);
    await expect(make({ invoice: null }).svc.create('t', 'u', B, { invoiceId: INV })).rejects.toThrow('Invoice not found.');
    await expect(make().svc.create('t', 'u', B, {})).rejects.toBeInstanceOf(BadRequestException);
  });

  it('is idempotent: reuses a fresh open link for the same amount', async () => {
    const existing = { id: 'pl0', url: 'https://accept.paymob.com/unifiedcheckout/?publicKey=pk&clientSecret=old', amount_cents: 119900, status: 'created', provider_ref: 'pi_test_0', provider_order_id: '41', created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 3600_000).toISOString() };
    const { svc, paymob } = make({ existing });
    const r = await svc.create('t', 'u', B, { invoiceId: INV });
    expect(paymob.createIntention).not.toHaveBeenCalled();
    expect(r).toMatchObject({ id: 'pl0', reused: true, url: existing.url });
  });

  it('never reuses a planted row (foreign URL / no Paymob ids) — mints a fresh link instead', async () => {
    for (const planted of [
      { url: 'https://evil.example/pay', provider_ref: 'x', provider_order_id: '1' },
      { url: 'https://accept.paymob.com/unifiedcheckout/?publicKey=OTHER&clientSecret=x', provider_ref: 'x', provider_order_id: '1' },
      { url: 'https://accept.paymob.com/unifiedcheckout/?publicKey=pk&clientSecret=x', provider_ref: null, provider_order_id: null },
    ]) {
      const { svc, paymob } = make({ existing: { id: 'evil', amount_cents: 119900, status: 'created', created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 3600_000).toISOString(), ...planted } });
      const r = await svc.create('t', 'u', B, { invoiceId: INV });
      expect(paymob.createIntention).toHaveBeenCalledTimes(1);
      expect(r.url).toBe('https://accept.paymob.com/unifiedcheckout/?publicKey=pk&clientSecret=cs');
    }
  });

  it('refuses to hand out a link Paymob gave no order id for', async () => {
    await expect(make({ noOrderId: true }).svc.create('t', 'u', B, { invoiceId: INV })).rejects.toMatchObject({ response: { error: 'payment_link_unverifiable' } });
  });

  it('dealId picks the deal\'s open invoice', async () => {
    const { svc, user } = make();
    await svc.create('t', 'u', B, { dealId: 'd1' });
    const inv = user.ops.find((o) => o.table === 'invoices')!;
    expect(inv.filters).toEqual(expect.arrayContaining([['eq', 'deal_id', 'd1'], ['in', 'status', ['sent', 'partial', 'overdue']]]));
  });
});

describe('Paymob callback for invoice links', () => {
  const link = { id: 'pl1', business_id: B, invoice_id: INV, amount_cents: 119900, currency: 'EGP', status: 'created' };
  const tx = (over: Record<string, unknown> = {}) => ({ id: 987, success: true, pending: false, is_voided: false, is_refunded: false, amount_cents: 119900, currency: 'EGP', order: { id: 424242, merchant_order_id: `${INVOICE_ORDER_PREFIX}11111111-1` }, ...over });

  it('records one card payment, notifies the owner, starts the chain', async () => {
    const automation = { onInvoicePaid: jest.fn().mockResolvedValue(undefined) };
    const { svc, admin, notifications } = make({ link, automation });
    const r = await svc.applyInvoiceCallback(tx(), `${INVOICE_ORDER_PREFIX}11111111-1`);
    expect(r).toEqual({ handled: true, paid: true, invoiceId: INV });
    const claim = admin.ops.find((o) => o.table === 'payment_links' && o.method === 'update')!;
    expect(claim.filters).toEqual(expect.arrayContaining([['eq', 'id', 'pl1'], ['eq', 'business_id', B], ['in', 'status', ['created', 'sent', 'failed', 'cancelled', 'expired']]]));
    const pay = admin.ops.find((o) => o.table === 'payments' && o.method === 'insert')!;
    expect(pay.args[0]).toMatchObject({ business_id: B, invoice_id: INV, amount: 1199, currency: 'EGP', method: 'card', reference: 'Paymob TEST 987' });
    expect(notifications.sendToUser).toHaveBeenCalledWith('owner-1', expect.anything(), expect.objectContaining({ invoiceId: INV }), B);
    expect(automation.onInvoicePaid).toHaveBeenCalledWith(B, INV, { source: 'paymob' });
    // M2: an allowed notification type (live notifications_type_check), so the feed row is kept.
    expect((notifications.sendToUser as jest.Mock).mock.calls[0][2].type).toBe('payment_link_paid');
  });

  it.each(['cancelled', 'expired'])('M1: a %s link paid later is still recorded, and the owner is asked to reconcile', async (status) => {
    const { svc, admin, notifications } = make({ link: { ...link, status } });
    const r = await svc.applyInvoiceCallback(tx(), 'x');
    expect(r).toEqual({ handled: true, paid: true, invoiceId: INV, late: true });
    expect(admin.ops.some((o) => o.table === 'payments' && o.method === 'insert')).toBe(true);
    const [, msg, data] = (notifications.sendToUser as jest.Mock).mock.calls[0];
    expect(msg.titleEn).toBe('Online payment needs your attention');
    expect(data).toMatchObject({ type: 'payment_link_paid', severity: 'warn' });
  });

  it('M1: a new link supersedes failed links too', async () => {
    const { svc, admin } = make();
    await svc.create('t', 'u', B, { invoiceId: INV } as any);
    const sup = admin.ops.find((o) => o.table === 'payment_links' && o.method === 'update' && o.args[0].status === 'cancelled')!;
    expect(sup.filters).toEqual(expect.arrayContaining([['eq', 'business_id', B], ['in', 'status', ['created', 'sent', 'failed']]]));
  });

  it('M4: a payment that settles the invoice closes its open installments (pinned to the business)', async () => {
    const settled = make({ link, invoiceTotals: { total: 1199, amount_paid: 1199 } });
    await settled.svc.applyInvoiceCallback(tx(), 'x');
    const close = settled.admin.ops.find((o) => o.table === 'invoice_installments' && o.method === 'update')!;
    expect(close.args[0]).toMatchObject({ status: 'paid' });
    expect(close.filters).toEqual(expect.arrayContaining([['eq', 'business_id', B], ['eq', 'invoice_id', INV], ['in', 'status', ['pending', 'overdue']]]));
    const partial = make({ link, invoiceTotals: { total: 2000, amount_paid: 1199 } });
    await partial.svc.applyInvoiceCallback(tx(), 'x');
    expect(partial.admin.ops.some((o) => o.table === 'invoice_installments')).toBe(false); // not settled → nothing closed
  });

  it.each([['refund', { is_refunded: true }], ['void', { is_voided: true }]])('M5: %s of a paid link → business event + owner notice, no new payment', async (kind, over) => {
    const { svc, admin, notifications } = make({ link: { ...link, status: 'paid' } });
    expect(await svc.applyInvoiceCallback(tx(over), 'x')).toEqual({ handled: true, paid: true, reversed: kind });
    const ev = admin.ops.find((o) => o.table === 'business_events' && o.method === 'insert')!;
    expect(ev.args[0]).toMatchObject({ business_id: B, kind: `paymob.invoice_${kind}` });
    expect((notifications.sendToUser as jest.Mock).mock.calls[0][2]).toMatchObject({ type: 'needs_attention', invoiceId: INV });
    expect(admin.ops.some((o) => o.table === 'payments')).toBe(false);
  });

  it('a retried callback never pays twice', async () => {
    const already = make({ link: { ...link, status: 'paid' } });
    expect(await already.svc.applyInvoiceCallback(tx(), 'x')).toEqual({ handled: true, idempotent: true });
    expect(already.admin.ops.some((o) => o.table === 'payments')).toBe(false);
    const race = make({ link, claimed: false });
    expect(await race.svc.applyInvoiceCallback(tx(), 'x')).toEqual({ handled: true, idempotent: true });
    expect(race.admin.ops.some((o) => o.table === 'payments')).toBe(false);
  });

  it.each([
    ['amount mismatch', { amount_cents: 100 }, 'amount_mismatch'],
    ['currency mismatch', { currency: 'USD' }, 'amount_mismatch'],
    ['not successful', { success: false }, 'not_successful'],
    ['pending', { pending: true }, 'not_successful'],
    ['voided', { is_voided: true }, 'not_successful'],
    ['refunded', { is_refunded: true }, 'not_successful'],
  ])('%s → no payment recorded', async (_n, over, reason) => {
    const { svc, admin } = make({ link });
    expect(await svc.applyInvoiceCallback(tx(over), 'x')).toMatchObject({ handled: true, paid: false, reason });
    expect(admin.ops.some((o) => o.table === 'payments')).toBe(false);
  });

  it('looks the link up by the HMAC-signed order.id, not merchant_order_id', async () => {
    const { svc, admin } = make({ link });
    await svc.applyInvoiceCallback(tx(), `${INVOICE_ORDER_PREFIX}someone-elses-link`);
    const find = admin.ops.find((o) => o.table === 'payment_links' && o.method === 'select')!;
    expect(find.filters).toEqual(expect.arrayContaining([['eq', 'provider_order_id', '424242']]));
    expect(await make({ link }).svc.applyInvoiceCallback(tx({ order: { merchant_order_id: 'rqinv-x' } }), 'rqinv-x')).toEqual({ handled: false, reason: 'no_order_id' });
  });

  it('unknown order → not handled', async () => {
    const { svc } = make({ link: null });
    expect(await svc.applyInvoiceCallback(tx(), 'x')).toEqual({ handled: false, reason: 'no_link' });
  });

  it('C2/M3: BillingService routes on the SIGNED order.id (our invoice link) — never on merchant_order_id', async () => {
    const paymentLinks = { ownsOrder: jest.fn(async (id: string) => id === '424242'), applyInvoiceCallback: jest.fn().mockResolvedValue({ handled: true, paid: true }) };
    const adminFrom = jest.fn();
    const billing = new BillingService({ admin: () => ({ from: adminFrom }) } as any, {} as any, {} as any, {} as any, paymentLinks as any);
    // merchant_order_id says "subscription", but the signed order is an invoice link → invoice path.
    expect(await billing.applyCallback({ obj: tx({ order: { id: 424242, merchant_order_id: 'raqimo-7031393b-business-1766400000000' } }) })).toEqual({ handled: true, paid: true });
    expect(paymentLinks.ownsOrder).toHaveBeenCalledWith('424242');
    expect(adminFrom).not.toHaveBeenCalled();
    // No order id at all → ignored, whatever merchant_order_id claims.
    expect(await billing.applyCallback({ obj: tx({ order: { merchant_order_id: `${INVOICE_ORDER_PREFIX}x` } }) })).toEqual({ handled: false, reason: 'no_order_id' });
  });

  it('C2/M3: a subscription callback matches the pending checkout by raw.paymob_order_id and ignores an edited merchant_order_id', async () => {
    const paymentLinks = { ownsOrder: jest.fn(async () => false), applyInvoiceCallback: jest.fn() };
    const a = db((o) => o.table === 'payment_transactions' && o.method === 'select' && o.filters.some((f) => f[1] === 'raw->>paymob_order_id' && f[2] === '555')
      ? { data: o.filters.some((f) => f[1] === 'transaction_id') ? null : { business_id: B, amount_cents: 119900, raw: { plan: 'pro' }, order_id: 'raqimo-7031393b-pro-1766400000000' }, error: null }
      : { data: null, error: null });
    const billing = new BillingService({ admin: () => a.client } as any, {} as any, {} as any, {} as any, paymentLinks as any);
    // A replay pointing merchant_order_id at another checkout: only the signed order 555 decides.
    const out = await billing.applyCallback({ obj: tx({ id: 1, order: { id: 555, merchant_order_id: 'raqimo-deadbeef-business-1' } }) });
    expect(out).toMatchObject({ handled: true });
    const find = a.ops.find((o) => o.table === 'payment_transactions' && o.filters.some((f) => f[1] === 'raw->>paymob_order_id'))!;
    expect(find.filters.some((f) => f[1] === 'order_id')).toBe(false);
    const up = a.ops.find((o) => o.table === 'payment_transactions' && o.method === 'upsert')!;
    expect(up.args[0]).toMatchObject({ business_id: B, order_id: 'raqimo-7031393b-pro-1766400000000' });
    // Unknown signed order → never activates.
    const none = new BillingService({ admin: () => db(() => ({ data: null, error: null })).client } as any, {} as any, {} as any, {} as any, paymentLinks as any);
    expect(await none.applyCallback({ obj: tx({ order: { id: 999, merchant_order_id: 'raqimo-7031393b-pro-1766400000000' } }) })).toEqual({ handled: false, reason: 'no_pending_match' });
  });

  it('C2/M3: checkout stores the signed Paymob order id and refuses when Paymob gives none', async () => {
    const inserts: any[] = [];
    const a = { from: (t: string) => ({ insert: async (row: any) => { inserts.push({ t, row }); return { error: null }; } }) };
    const u = db((o) => (o.table === 'businesses' ? { data: { id: B, name: 'Raqimo Teck', phone: null, email: null }, error: null } : { data: null, error: null }));
    const mk = (orderId: string | null) => new BillingService({ admin: () => a, forUser: () => u.client } as any,
      { createIntention: jest.fn().mockResolvedValue({ clientSecret: 'cs', intentionId: 'pi', orderId, checkoutUrl: 'https://accept.paymob.com/x' }) } as any, {} as any, {} as any);
    await mk('777').startCheckout({ id: 'u1', email: 'o@x.test', accessToken: 't' } as any, B, { plan: 'pro' } as any);
    expect(inserts[0].row).toMatchObject({ business_id: B, status: 'pending', raw: expect.objectContaining({ plan: 'pro', paymob_order_id: '777' }) });
    await expect(mk(null).startCheckout({ id: 'u1', email: 'o@x.test', accessToken: 't' } as any, B, { plan: 'pro' } as any)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(inserts).toHaveLength(1);
  });
});

describe('Q1: Paymob errors carry a stable code', () => {
  it.each([[404, 'paymob_config'], [502, 'paymob_busy']])('HTTP %s -> %s', async (status, code) => {
    ENV = { PAYMOB_ENABLED: true, PAYMOB_SECRET_KEY: 'egy_sk_test_abc', PAYMOB_BASE_URL: 'https://accept.paymob.com', PAYMOB_INTENTION_PATH: '/v1/intention/', PAYMOB_CARD_INTEGRATION_ID: '1' };
    (global as any).fetch = jest.fn(async () => ({ ok: false, status, text: async () => '{"detail":"Integration ID/Name does not exist"}' }));
    const p = new PaymobService();
    await expect(p.createIntention({ amountCents: 100, currency: 'EGP', merchantOrderId: 'm', billing: { firstName: 'a', lastName: 'b', email: 'a@b.test', phone: '+20' } }))
      .rejects.toMatchObject({ response: expect.objectContaining({ error: code }) });
  });
});

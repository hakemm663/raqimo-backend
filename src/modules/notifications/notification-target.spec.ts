import { money, withTarget } from './notification-target';

describe('withTarget', () => {
  it('opens the invoice itself, whichever way the id is spelled', () => {
    expect(withTarget({ type: 'invoice_viewed', invoice_id: 'i1' })).toMatchObject({ route: 'invoices', invoice_id: 'i1', url: '/app/invoices?invoice=i1' });
    expect(withTarget({ type: 'payment_link_paid', route: 'invoices', invoiceId: 'i2' })).toMatchObject({ invoice_id: 'i2', url: '/app/invoices?invoice=i2' });
  });
  it('keeps the database route and falls back to home', () => {
    expect(withTarget({ type: 'delivery_failed', route: 'deliveries', entity_id: 'd1' })).toMatchObject({ route: 'deliveries', entity_id: 'd1', url: '/app/ops-deliveries' });
    expect(withTarget({ type: 'something_new' })).toMatchObject({ route: 'home', url: '/app' });
    expect(withTarget({ type: 'x', route: 'not-a-page' }).url).toBe('/app');
  });
  it('sends text only and no empty keys (FCM refuses them)', () => {
    expect('gone' in withTarget({ type: 'x', gone: undefined })).toBe(false);
  });
});

describe('money', () => {
  it('groups thousands and uses the local currency word in Arabic', () => {
    expect(money(66650, 'EGP')).toBe('EGP 66,650');
    expect(money('84800.5', 'EGP', true)).toBe('84,800.5 ج.م');
    expect(money(10, 'USD', true)).toBe('10 USD');
  });
});

import { subscriptionConfirmEmail } from './billing.emails';

describe('subscriptionConfirmEmail', () => {
  const base = {
    businessName: 'Raqimo <Teck>',
    planNameEn: 'Pro', planNameAr: 'برو', amountEgp: 1199,
    periodStart: '2026-12-16T10:00:00.000Z', periodEnd: '2027-01-16T10:00:00.000Z',
    reference: 'raqimo-d13b209c-pro-1765879200000',
    card: { brand: 'Visa', last4: '4242' },
    appUrl: 'https://app.raqmio.com/',
  };

  it('is one bilingual email with a receipt and links into the app', () => {
    const t = subscriptionConfirmEmail(base);
    expect(t.subject).toBe('Your Raqimo Pro plan is active · خطة برو في رقيمو مفعّلة');
    expect(t.html).toContain('dir="ltr"');
    expect(t.html).toContain('dir="rtl"');
    expect(t.html).toContain('1,199.00 EGP');
    expect(t.html).toContain('1,199.00 ج.م');
    expect(t.html).toContain('Visa •••• 4242');
    expect(t.html).toContain('2026-12-16 → 2027-01-16');
    expect(t.html).toContain('raqimo-d13b209c-pro-1765879200000');
    expect(t.html).toContain('href="https://app.raqmio.com/app/settings-plan"');
    expect(t.html).not.toContain('app.raqmio.com//app');
  });

  it('escapes the business name and leaves out the card when Paymob sent none', () => {
    const t = subscriptionConfirmEmail({ ...base, card: null });
    expect(t.html).toContain('Raqimo &lt;Teck&gt;');
    expect(t.html).not.toContain('<Teck>');
    expect(t.html).not.toContain('Paid with');
  });
});

import { trialDayEmail, trialEndedEmail, welcomeEmail, LifecycleBusiness, Progress } from './lifecycle.emails';

const biz: LifecycleBusiness = {
  businessName: 'Nile <Foods>', ownerName: 'Mona', businessType: 'agency',
  modules: ['invoices', 'proposals', 'crm', 'projects', 'expenses'], appUrl: 'https://app.raqmio.com',
};
const none: Progress = { invoices: 0, customers: 0, products: 0, expenses: 0, proposals: 0, orders: 0 };

describe('lifecycle emails', () => {
  it('welcome lists the business modules, the trial end and both languages', () => {
    const m = welcomeEmail(biz, '2026-12-22T18:07:48Z');
    expect(m.subject).toContain('agency');
    expect(m.html).toContain('Proposals');
    expect(m.html).toContain('عروض الأسعار');
    expect(m.html).toContain('dir="rtl"');
    expect(m.html).toContain('https://app.raqmio.com/app');
    expect(m.text).toContain('https://app.raqmio.com/app');
  });

  it('escapes names so a business name cannot inject HTML', () => {
    const m = welcomeEmail(biz, null);
    expect(m.html).not.toContain('<Foods>');
    expect(m.html).toContain('Nile &lt;Foods&gt;');
  });

  it('trial day shows the countdown and only steps not yet done', () => {
    const m = trialDayEmail(biz, { daysLeft: 4, trialDays: 7, trialEndsAt: '2026-12-22T18:00:00Z', progress: { ...none, invoices: 2, customers: 1 }, cheapestPlanEgp: 799 });
    expect(m.subject).toContain('4 days left');
    expect(m.html).toContain('Day 3 of 7');
    expect(m.html).toContain('2 invoices');
    expect(m.html).not.toContain('Send your first invoice');
    expect(m.html).toContain('Send a proposal');
    expect(m.html).not.toContain('See plans'); // not urgent yet
  });

  it('the last two days add the plan prices and a plans button', () => {
    const m = trialDayEmail(biz, { daysLeft: 1, trialDays: 7, trialEndsAt: '2026-12-22T18:00:00Z', progress: none, cheapestPlanEgp: 799 });
    expect(m.subject).toContain('1 day left');
    expect(m.html).toContain('EGP 799');
    expect(m.html).toContain('/app/settings-plan');
  });

  it('trial ended lists every plan with its price', () => {
    const m = trialEndedEmail(biz, [
      { nameEn: 'Starter', nameAr: 'المبتدئ', priceEgp: 799, featuresEn: ['50 invoices/month'], featuresAr: ['50 فاتورة/شهر'] },
      { nameEn: 'Pro', nameAr: 'برو', priceEgp: 1199, featuresEn: ['Unlimited invoices'], featuresAr: ['فواتير غير محدودة'] },
    ]);
    expect(m.html).toContain('EGP 1,199 / month');
    expect(m.html).toContain('1,199 جنيه / شهر');
    expect(m.html).toContain('Your data is safe');
  });
});

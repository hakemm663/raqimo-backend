import { brandEmail, button, countdown, esc, h1, list, p, strong } from '../../email/brand';

/**
 * Lifecycle emails for a business owner: welcome, a daily trial countdown,
 * and "your trial ended". Each is bilingual (English, then Arabic) because
 * Raqimo doesn't store a per-user language yet.
 */

type Bi = [en: string, ar: string];

const TYPE_LABEL: Record<string, Bi> = {
  freelancer: ['freelance work', 'عملك الحر'],
  agency: ['agency', 'وكالتك'],
  services: ['service business', 'نشاطك الخدمي'],
  retail: ['store', 'متجرك'],
  pharmacy: ['pharmacy', 'صيدليتك'],
  furniture: ['furniture business', 'نشاط الأثاث'],
  restaurant: ['restaurant', 'مطعمك'],
  online_store: ['online store', 'متجرك الإلكتروني'],
  ecommerce: ['online store', 'متجرك الإلكتروني'],
  other: ['business', 'نشاطك'],
};

/** What each module does for the owner, in one line. Order = importance. */
const MODULE_LINES: [key: string, en: [string, string], ar: [string, string]][] = [
  ['invoices', ['Invoices & payments', 'Send invoices, record payments and see who owes you.'], ['الفواتير والمدفوعات', 'أرسل الفواتير وسجّل المدفوعات واعرف من عليه فلوس.']],
  ['proposals', ['Proposals', 'Price a job, send it, and turn an accepted one into an invoice in one tap.'], ['عروض الأسعار', 'سعّر الشغل وأرسله وحوّل العرض المقبول لفاتورة بضغطة.']],
  ['crm', ['Leads & pipeline', 'Track every lead and deal, with follow-up reminders.'], ['العملاء المحتملون والصفقات', 'تابع كل عميل محتمل وصفقة مع تذكير بالمتابعة.']],
  ['projects', ['Projects & tasks', 'Plan the work for each client and see what is late.'], ['المشاريع والمهام', 'خطّط شغل كل عميل واعرف المتأخر.']],
  ['orders', ['Orders', 'Take orders from WhatsApp, social or the counter — invoice and stock follow.'], ['الطلبات', 'استقبل الطلبات من واتساب أو السوشيال أو الكاشير — والفاتورة والمخزون يتحدثوا.']],
  ['pos', ['Quick sale', 'Sell at the counter in seconds.'], ['البيع السريع', 'بيع من الكاشير في ثواني.']],
  ['inventory', ['Stock', 'Know what is running low before you run out.'], ['المخزون', 'اعرف الناقص قبل ما يخلص.']],
  ['deliveries', ['Deliveries', 'Dispatch couriers and send customers a live tracking link.'], ['التوصيل', 'وزّع المناديب وابعت للعميل رابط تتبع مباشر.']],
  ['expenses', ['Expenses', 'Snap receipts and see where the money goes.'], ['المصروفات', 'صوّر الإيصالات واعرف الفلوس بتروح فين.']],
  ['attendance', ['Team & attendance', 'Check-ins, shifts and leave for your team.'], ['الفريق والحضور', 'الحضور والورديات والإجازات لفريقك.']],
  ['reports', ['Reports', 'Profit, cash and what sells — from your real numbers.'], ['التقارير', 'الربح والكاش والأكثر مبيعًا — من أرقامك الحقيقية.']],
];

export interface LifecycleBusiness {
  businessName: string;
  ownerName: string | null;
  businessType: string | null;
  modules: string[];
  appUrl: string;
}

function hello(b: LifecycleBusiness): Bi {
  const n = esc(b.ownerName || b.businessName);
  return [`Hi ${n},`, `أهلاً ${n}،`];
}

function moduleLines(modules: string[], lang: 0 | 1, max = 5): [string, string][] {
  return MODULE_LINES.filter(([k]) => modules.includes(k)).slice(0, max).map(([, en, ar]) => (lang ? ar : en));
}

const fmtDate = (iso: string, lang: 0 | 1) =>
  new Date(iso).toLocaleDateString(lang ? 'ar-EG' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Cairo' });

export interface Mail { subject: string; html: string; text: string }

function textOf(lines: string[]): string {
  return lines.filter(Boolean).join('\n\n');
}

// ── Welcome ────────────────────────────────────────────────────────────────

export function welcomeEmail(b: LifecycleBusiness, trialEndsAt: string | null): Mail {
  const type = TYPE_LABEL[b.businessType ?? 'other'] ?? TYPE_LABEL.other;
  const [hiEn, hiAr] = hello(b);
  const app = `${b.appUrl}/app`;
  const endsEn = trialEndsAt ? fmtDate(trialEndsAt, 0) : null;
  const endsAr = trialEndsAt ? fmtDate(trialEndsAt, 1) : null;
  const en = [
    h1(`Welcome to Raqimo, ${b.ownerName || b.businessName}`),
    p(hiEn),
    p(`${strong(b.businessName)} is set up. Here is what Raqimo will run for your ${esc(type[0])}:`),
    list(moduleLines(b.modules, 0), 'ltr'),
    endsEn ? p(`Your free trial gives you every feature for 7 days, until ${strong(endsEn)}. No card needed.`) : '',
    p(`Start with one thing today — most owners send their first invoice in under two minutes.`),
    `<div style="margin:18px 0 4px;">${button(app, 'Open Raqimo')}</div>`,
  ].join('');
  const ar = [
    h1(`أهلاً بك في رقيمو`),
    p(hiAr),
    p(`تم تجهيز ${strong(b.businessName)}. ده اللي رقيمو هيديره لـ${esc(type[1])}:`),
    list(moduleLines(b.modules, 1), 'rtl'),
    endsAr ? p(`تجربتك المجانية فيها كل المميزات لمدة 7 أيام، حتى ${strong(endsAr)}. بدون بطاقة.`) : '',
    p(`ابدأ بحاجة واحدة النهارده — أغلب أصحاب الأعمال بيبعتوا أول فاتورة في أقل من دقيقتين.`),
    `<div style="margin:18px 0 4px;">${button(app, 'افتح رقيمو')}</div>`,
  ].join('');
  return {
    subject: `Welcome to Raqimo — your ${type[0]} is ready · أهلاً بك في رقيمو`,
    html: brandEmail([{ dir: 'ltr', html: en }, { dir: 'rtl', html: ar }], { preheader: endsEn ? `Your free trial runs until ${endsEn}.` : 'Your workspace is ready.' }),
    text: textOf([
      `Welcome to Raqimo, ${b.ownerName || b.businessName}.`,
      `${b.businessName} is set up. What Raqimo will run for you:`,
      moduleLines(b.modules, 0).map(([t, d]) => `- ${t}: ${d}`).join('\n'),
      endsEn ? `Your free trial runs until ${endsEn}.` : '',
      `Open Raqimo: ${app}`,
    ]),
  };
}

// ── Daily trial countdown ──────────────────────────────────────────────────

export interface Progress {
  invoices: number;
  customers: number;
  products: number;
  expenses: number;
  proposals: number;
  orders: number;
}

/** Next steps the owner hasn't done yet, best first, for their modules. */
function nextSteps(pr: Progress, modules: string[], lang: 0 | 1): [string, string][] {
  const s: [boolean, Bi, Bi][] = [
    [pr.customers === 0, ['Add your first customer', 'Their invoices, payments and history live in one place.'], ['أضف أول عميل', 'فواتيره ومدفوعاته وتاريخه في مكان واحد.']],
    [modules.includes('proposals') && pr.proposals === 0, ['Send a proposal', 'An accepted proposal becomes an invoice in one tap.'], ['ابعت عرض سعر', 'العرض المقبول بيتحول لفاتورة بضغطة.']],
    [pr.products === 0, ['Add what you sell', 'Then invoices and orders fill themselves.'], ['أضف منتجاتك أو خدماتك', 'وبعدها الفواتير والطلبات بتتملي لوحدها.']],
    [modules.includes('orders') && pr.orders === 0, ['Take your first order', 'From WhatsApp, social or the counter.'], ['استقبل أول طلب', 'من واتساب أو السوشيال أو الكاشير.']],
    [pr.invoices === 0, ['Send your first invoice', 'And see exactly who owes you.'], ['ابعت أول فاتورة', 'واعرف بالظبط مين عليه فلوس.']],
    [pr.expenses === 0, ['Record an expense', 'Snap a receipt — Raqimo reads it.'], ['سجّل مصروف', 'صوّر الإيصال ورقيمو يقراه.']],
  ];
  return s.filter(([todo]) => todo).slice(0, 3).map(([, en, ar]) => (lang ? ar : en));
}

function doneLine(pr: Progress, lang: 0 | 1): string | null {
  const parts: string[] = [];
  const add = (n: number, en: [string, string], ar: string) => {
    if (n > 0) parts.push(lang ? `${n} ${ar}` : `${n} ${n === 1 ? en[0] : en[1]}`);
  };
  add(pr.invoices, ['invoice', 'invoices'], 'فاتورة');
  add(pr.customers, ['customer', 'customers'], 'عميل');
  add(pr.orders, ['order', 'orders'], 'طلب');
  add(pr.proposals, ['proposal', 'proposals'], 'عرض سعر');
  add(pr.expenses, ['expense', 'expenses'], 'مصروف');
  if (!parts.length) return null;
  return lang ? `لحد دلوقتي: ${parts.join('، ')}.` : `So far you have ${parts.join(', ')}.`;
}

export function trialDayEmail(b: LifecycleBusiness, a: { daysLeft: number; trialDays: number; trialEndsAt: string; progress: Progress; cheapestPlanEgp: number }): Mail {
  const used = Math.min(a.trialDays, Math.max(1, a.trialDays - a.daysLeft));
  const [hiEn, hiAr] = hello(b);
  const app = `${b.appUrl}/app`;
  const plans = `${b.appUrl}/app/settings-plan`;
  const urgent = a.daysLeft <= 2;
  const leftEn = a.daysLeft === 1 ? '1 day left' : `${a.daysLeft} days left`;
  const leftAr = a.daysLeft === 1 ? 'باقي يوم واحد' : a.daysLeft === 2 ? 'باقي يومين' : `باقي ${a.daysLeft} أيام`;
  const endsEn = fmtDate(a.trialEndsAt, 0);
  const endsAr = fmtDate(a.trialEndsAt, 1);
  const stepsEn = nextSteps(a.progress, b.modules, 0);
  const stepsAr = nextSteps(a.progress, b.modules, 1);
  const doneEn = doneLine(a.progress, 0);
  const doneAr = doneLine(a.progress, 1);
  const price = a.cheapestPlanEgp.toLocaleString('en-US');

  const en = [
    h1(`${leftEn} in your Raqimo trial`),
    countdown(used, a.trialDays, `Day ${used} of ${a.trialDays} · ends ${endsEn}`),
    p(hiEn),
    doneEn ? p(esc(doneEn)) : p(`You haven't been back to ${strong(b.businessName)} today — here's a quick way to get value from your trial:`),
    stepsEn.length ? list(stepsEn, 'ltr') : '',
    urgent ? p(`After ${strong(endsEn)} your workspace pauses until you pick a plan (from EGP ${price}/month). Nothing is deleted.`) : '',
    `<div style="margin:18px 0 4px;">${button(app, 'Continue in Raqimo')}${urgent ? ` &nbsp; ${button(plans, 'See plans', 'quiet')}` : ''}</div>`,
  ].join('');
  const ar = [
    h1(`${leftAr} في تجربتك المجانية`),
    countdown(used, a.trialDays, `اليوم ${used} من ${a.trialDays} · تنتهي ${endsAr}`),
    p(hiAr),
    doneAr ? p(esc(doneAr)) : p(`ما رجعتش لـ${strong(b.businessName)} النهارده — دي أسرع طريقة تستفيد من تجربتك:`),
    stepsAr.length ? list(stepsAr, 'rtl') : '',
    urgent ? p(`بعد ${strong(endsAr)} مساحة عملك هتتوقف لحد ما تختار خطة (من ${price} جنيه/شهر). مفيش حاجة هتتمسح.`) : '',
    `<div style="margin:18px 0 4px;">${button(app, 'كمّل في رقيمو')}${urgent ? ` &nbsp; ${button(plans, 'شوف الخطط', 'quiet')}` : ''}</div>`,
  ].join('');
  return {
    subject: `${leftEn} in your free trial · ${leftAr}`,
    html: brandEmail([{ dir: 'ltr', html: en }, { dir: 'rtl', html: ar }], { preheader: `Day ${used} of ${a.trialDays} — your trial ends ${endsEn}.` }),
    text: textOf([
      `${leftEn} in your Raqimo trial (day ${used} of ${a.trialDays}, ends ${endsEn}).`,
      doneEn ?? '',
      stepsEn.map(([t, d]) => `- ${t}: ${d}`).join('\n'),
      `Continue: ${app}`,
      urgent ? `Plans: ${plans}` : '',
    ]),
  };
}

// ── Trial ended ────────────────────────────────────────────────────────────

export interface PlanLine { nameEn: string; nameAr: string; priceEgp: number; featuresEn: readonly string[]; featuresAr: readonly string[] }

export function trialEndedEmail(b: LifecycleBusiness, plans: PlanLine[]): Mail {
  const [hiEn, hiAr] = hello(b);
  const url = `${b.appUrl}/app/settings-plan`;
  const row = (pl: PlanLine, lang: 0 | 1) => {
    const price = pl.priceEgp.toLocaleString('en-US');
    const name = lang ? pl.nameAr : pl.nameEn;
    const per = lang ? `${price} جنيه / شهر` : `EGP ${price} / month`;
    const feats = (lang ? pl.featuresAr : pl.featuresEn).slice(0, 2).join(lang ? ' · ' : ' · ');
    return `<tr><td style="padding:10px 0;border-bottom:1px solid #EEF1F4;"><strong style="color:#0B1220;">${esc(name)}</strong><br/><span style="color:#64748B;font-size:12px;">${esc(feats)}</span></td><td style="padding:10px 0;border-bottom:1px solid #EEF1F4;white-space:nowrap;font-weight:700;color:#0B1220;text-align:${lang ? 'left' : 'right'};">${esc(per)}</td></tr>`;
  };
  const table = (lang: 0 | 1) => `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin:4px 0 16px;">${plans.map((pl) => row(pl, lang)).join('')}</table>`;
  const en = [
    h1('Your Raqimo free trial has ended'),
    p(hiEn),
    p(`The 7-day trial for ${strong(b.businessName)} is over, so your workspace is paused. ${strong('Your data is safe')} — every invoice, customer and record is kept.`),
    p('Pick a plan to keep going:'),
    table(0),
    `<div style="margin:18px 0 4px;">${button(url, 'Choose a plan')}</div>`,
  ].join('');
  const ar = [
    h1('انتهت تجربتك المجانية في رقيمو'),
    p(hiAr),
    p(`انتهت تجربة الـ7 أيام لـ${strong(b.businessName)}، فمساحة عملك متوقفة مؤقتًا. ${strong('بياناتك محفوظة')} — كل فاتورة وعميل وسجل موجود.`),
    p('اختار خطة علشان تكمّل:'),
    table(1),
    `<div style="margin:18px 0 4px;">${button(url, 'اختر خطة')}</div>`,
  ].join('');
  return {
    subject: 'Your Raqimo free trial has ended · انتهت تجربتك المجانية',
    html: brandEmail([{ dir: 'ltr', html: en }, { dir: 'rtl', html: ar }], { preheader: 'Your data is safe — pick a plan to keep going.' }),
    text: textOf([
      `Your Raqimo free trial for ${b.businessName} has ended. Your data is safe.`,
      plans.map((pl) => `- ${pl.nameEn}: EGP ${pl.priceEgp}/month`).join('\n'),
      `Choose a plan: ${url}`,
    ]),
  };
}

/**
 * Billing emails: subscription confirmation and trial reminders.
 * Matches the Raqimo brand identity used in support.emails.ts.
 */

import { brandEmail, button, esc, h1, p, strong } from '../../email/brand';

/** Billing emails use the shared Raqimo design (gradient header, logo). */
function shell(inner: string, dir: 'ltr' | 'rtl'): string {
  return brandEmail([{ dir, html: inner }]);
}

export interface SubConfirmInput {
  businessName: string;
  planNameEn: string;
  planNameAr: string;
  amountEgp: number;
  periodStart: string;
  periodEnd: string;
  /** Our checkout reference (merchant order id). */
  reference: string;
  card?: { brand: string | null; last4: string | null } | null;
  /** Web app base, e.g. https://app.raqmio.com */
  appUrl: string;
}

const egp = (n: number, ar: boolean) =>
  `${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${ar ? 'ج.م' : 'EGP'}`;

/** One row of the receipt table. Label and value are escaped. */
function row(label: string, value: string, dir: 'ltr' | 'rtl', last = false): string {
  const line = last ? '' : 'border-bottom:1px solid #EEF1F4;';
  const end = dir === 'rtl' ? 'left' : 'right';
  return `<tr><td style="padding:10px 0;color:#64748B;${line}">${esc(label)}</td>`
    + `<td style="padding:10px 0;font-weight:700;color:#0B1220;text-align:${end};${line}"><bdi>${esc(value)}</bdi></td></tr>`;
}

function receipt(rows: [string, string][], dir: 'ltr' | 'rtl'): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin:6px 0 20px;border:1px solid #E6EAEE;border-radius:12px;padding:4px 16px;">`
    + rows.map(([l, v], i) => row(l, v, dir, i === rows.length - 1)).join('') + '</table>';
}

/**
 * Sent once Paymob confirms a subscription payment (HMAC-verified webhook).
 * English and Arabic in one email, in the Raqimo design.
 */
export function subscriptionConfirmEmail(input: SubConfirmInput): { subject: string; html: string; subjectEn: string; subjectAr: string } {
  const from = input.periodStart.slice(0, 10);
  const until = input.periodEnd.slice(0, 10);
  const card = input.card?.last4 ? `${input.card.brand ?? 'Card'} •••• ${String(input.card.last4).slice(-4)}` : null;
  const app = input.appUrl.replace(/\/$/, '');
  const subjectEn = `Your Raqimo ${input.planNameEn} plan is active`;
  const subjectAr = `خطة ${input.planNameAr} في رقيمو مفعّلة`;

  const en = h1(`Payment received — ${input.planNameEn} is active`)
    + p(`Hi ${strong(input.businessName)}, thank you for subscribing. Your workspace is on the ${strong(input.planNameEn)} plan from today.`)
    + receipt([
      ['Plan', input.planNameEn],
      ['Amount paid', egp(input.amountEgp, false)],
      ...(card ? [['Paid with', card] as [string, string]] : []),
      ['Period', `${from} → ${until}`],
      ['Reference', input.reference],
    ], 'ltr')
    + `<p style="margin:0 0 20px;">${button(`${app}/app`, 'Open your workspace')}&nbsp; ${button(`${app}/app/settings-plan`, 'Manage subscription', 'quiet')}</p>`
    + p('Keep this email as your receipt. Questions? Just reply — a person from the Raqimo team will answer.');

  const ar = h1(`تم استلام الدفع — خطة ${input.planNameAr} مفعّلة`)
    + p(`مرحبًا ${strong(input.businessName)}، شكرًا لاشتراكك. مساحة عملك على خطة ${strong(input.planNameAr)} بدءًا من اليوم.`)
    + receipt([
      ['الخطة', input.planNameAr],
      ['المبلغ المدفوع', egp(input.amountEgp, true)],
      ...(card ? [['طريقة الدفع', card] as [string, string]] : []),
      ['الفترة', `${from} ← ${until}`],
      ['المرجع', input.reference],
    ], 'rtl')
    + `<p style="margin:0 0 20px;">${button(`${app}/app`, 'افتح مساحة عملك')}&nbsp; ${button(`${app}/app/settings-plan`, 'إدارة الاشتراك', 'quiet')}</p>`
    + p('احتفظ بهذا البريد كإيصال. لديك سؤال؟ رُدّ على هذه الرسالة وسيجيبك أحد أفراد فريق رقيمو.');

  return {
    subject: `${subjectEn} · ${subjectAr}`,
    subjectEn,
    subjectAr,
    html: brandEmail([{ dir: 'ltr', html: en }, { dir: 'rtl', html: ar }], {
      preheader: `${egp(input.amountEgp, false)} received · ${input.planNameEn} until ${until}`,
    }),
  };
}

/**
 * The plan became active without a payment through checkout (switched on by the
 * Raqimo team, a bank transfer, a gift). Says what is on and until when, and
 * never claims a payment we did not see.
 */
export function planActiveEmail(input: { businessName: string; planNameEn: string; planNameAr: string; featuresEn: readonly string[]; featuresAr: readonly string[]; periodEnd: string | null; appUrl: string }): { subject: string; html: string } {
  const app = input.appUrl.replace(/\/$/, '');
  const until = input.periodEnd?.slice(0, 10) ?? null;
  const list = (items: readonly string[]) => `<ul style="margin:0 0 20px;padding-inline-start:20px;color:#334155;line-height:1.8">${items.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>`;
  const en = h1(`Your ${input.planNameEn} plan is on`)
    + p(`Hi ${strong(input.businessName)}, your workspace is now on the ${strong(input.planNameEn)} plan${until ? ` until ${strong(until)}` : ''}. Everything it includes is already open:`)
    + list(input.featuresEn)
    + `<p style="margin:0 0 20px;">${button(`${app}/app`, 'Open your workspace')}</p>`
    + p('Not expecting this? Just reply and we will look into it.');
  const ar = h1(`خطة ${input.planNameAr} مفعّلة الآن`)
    + p(`مرحبًا ${strong(input.businessName)}، مساحة عملك الآن على خطة ${strong(input.planNameAr)}${until ? ` حتى ${strong(until)}` : ''}. كل ما تشمله متاح الآن:`)
    + list(input.featuresAr)
    + `<p style="margin:0 0 20px;">${button(`${app}/app`, 'افتح مساحة عملك')}</p>`
    + p('لم تكن تتوقع هذا؟ رُدّ على هذه الرسالة وسنراجع الأمر.');
  return {
    subject: `Your Raqimo ${input.planNameEn} plan is active · خطة ${input.planNameAr} مفعّلة`,
    html: brandEmail([{ dir: 'ltr', html: en }, { dir: 'rtl', html: ar }], { preheader: `${input.planNameEn} is on${until ? ` until ${until}` : ''}` }),
  };
}

/** Trial expiry warning sent 2 days before the trial ends. */
export function trialExpiryWarningEmail(input: { businessName: string; trialEndsAt: string }): { subjectEn: string; htmlEn: string; htmlAr: string; subjectAr: string } {
  const name = esc(input.businessName);
  const ends = input.trialEndsAt.slice(0, 10);
  return {
    subjectEn: 'Your Raqimo free trial ends in 2 days',
    subjectAr: 'تنتهي تجربتك المجانية في رقيمو خلال يومين',
    htmlEn: shell(
      `<p style="font-size:18px;font-weight:600;margin-bottom:16px">Your free trial ends on ${ends}</p>
       <p>Hi ${name},</p>
       <p>Your 7-day free trial of Raqimo ends on <strong>${ends}</strong>. After that, your workspace will be paused until you subscribe.</p>
       <p style="text-align:center;margin:24px 0">
         ${button('https://app.raqmio.com/app/settings-plan', 'Choose a plan')}
       </p>
       <p>Best,<br/>The Raqimo team</p>`,
      'ltr',
    ),
    htmlAr: shell(
      `<p style="font-size:18px;font-weight:600;margin-bottom:16px">تجربتك المجانية تنتهي في ${ends}</p>
       <p>مرحباً ${name}،</p>
       <p>تنتهي تجربتك المجانية في رقيمو لمدة 7 أيام في <strong>${ends}</strong>. بعد ذلك، سيتم إيقاف مساحة عملك مؤقتاً حتى تشترك.</p>
       <p style="text-align:center;margin:24px 0">
         ${button('https://app.raqmio.com/app/settings-plan', 'اختر خطة')}
       </p>
       <p>مع تحياتنا،<br/>فريق رقيمو</p>`,
      'rtl',
    ),
  };
}

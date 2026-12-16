/**
 * Billing emails: subscription confirmation and trial reminders.
 * Matches the Raqimo brand identity used in support.emails.ts.
 */

import { brandEmail, esc } from '../../email/brand';

/** Billing emails use the shared Raqimo design (gradient header, logo). */
function shell(inner: string, dir: 'ltr' | 'rtl'): string {
  return brandEmail([{ dir, html: inner }]);
}

export interface SubConfirmInput {
  businessName: string;
  planNameEn: string;
  planNameAr: string;
  amountEgp: number;
  periodEnd: string;
}

/** Subscription confirmation email sent after a successful Paymob payment. */
export function subscriptionConfirmEmail(input: SubConfirmInput): { subjectEn: string; subjectAr: string; htmlEn: string; htmlAr: string } {
  const name = esc(input.businessName);
  const planEn = esc(input.planNameEn);
  const planAr = esc(input.planNameAr);
  const amount = input.amountEgp.toFixed(2);
  const until = input.periodEnd.slice(0, 10);

  return {
    subjectEn: `Your Raqimo ${planEn} subscription is active`,
    subjectAr: `اشتراكك في رقيمو ${planAr} مفعّل الآن`,
    htmlEn: shell(
      `<p style="font-size:18px;font-weight:600;margin-bottom:16px">🎉 Your subscription is active</p>
       <p>Hi ${name},</p>
       <p>Your payment of <strong>${amount} EGP</strong> was successful. The <strong>${planEn}</strong> plan is now active for your business.</p>
       <table style="width:100%;border-collapse:collapse;margin:16px 0">
         <tr><td style="padding:8px 0;color:#64748b;border-bottom:1px solid #e2e8f0">Plan</td><td style="padding:8px 0;font-weight:600;text-align:right;border-bottom:1px solid #e2e8f0">${planEn}</td></tr>
         <tr><td style="padding:8px 0;color:#64748b;border-bottom:1px solid #e2e8f0">Amount paid</td><td style="padding:8px 0;font-weight:600;text-align:right;border-bottom:1px solid #e2e8f0">${amount} EGP</td></tr>
         <tr><td style="padding:8px 0;color:#64748b">Valid until</td><td style="padding:8px 0;font-weight:600;text-align:right">${until}</td></tr>
       </table>
       <p>Your Raqimo workspace is fully unlocked. If you have any questions, reply to this email.</p>
       <p>Best,<br/>The Raqimo team</p>`,
      'ltr',
    ),
    htmlAr: shell(
      `<p style="font-size:18px;font-weight:600;margin-bottom:16px">🎉 اشتراكك مفعّل</p>
       <p>مرحباً ${name}،</p>
       <p>تم استلام دفعتك بنجاح بقيمة <strong>${amount} جنيه</strong>. خطة <strong>${planAr}</strong> مفعّلة الآن لعملك.</p>
       <table style="width:100%;border-collapse:collapse;margin:16px 0">
         <tr><td style="padding:8px 0;color:#64748b;border-bottom:1px solid #e2e8f0">الخطة</td><td style="padding:8px 0;font-weight:600;text-align:left;border-bottom:1px solid #e2e8f0">${planAr}</td></tr>
         <tr><td style="padding:8px 0;color:#64748b;border-bottom:1px solid #e2e8f0">المبلغ المدفوع</td><td style="padding:8px 0;font-weight:600;text-align:left;border-bottom:1px solid #e2e8f0">${amount} جنيه</td></tr>
         <tr><td style="padding:8px 0;color:#64748b">صالح حتى</td><td style="padding:8px 0;font-weight:600;text-align:left">${until}</td></tr>
       </table>
       <p>مساحة عملك في رقيمو مفتوحة بالكامل. إذا كان لديك أي سؤال، يمكنك الرد على هذا البريد.</p>
       <p>مع تحياتنا،<br/>فريق رقيمو</p>`,
      'rtl',
    ),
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
         <a href="https://app.raqmio.com/app/settings-plan" style="background:#2680EB;color:#fff;padding:12px 24px;border-radius:12px;text-decoration:none;font-weight:600">Choose a plan →</a>
       </p>
       <p>Best,<br/>The Raqimo team</p>`,
      'ltr',
    ),
    htmlAr: shell(
      `<p style="font-size:18px;font-weight:600;margin-bottom:16px">تجربتك المجانية تنتهي في ${ends}</p>
       <p>مرحباً ${name}،</p>
       <p>تنتهي تجربتك المجانية في رقيمو لمدة 7 أيام في <strong>${ends}</strong>. بعد ذلك، سيتم إيقاف مساحة عملك مؤقتاً حتى تشترك.</p>
       <p style="text-align:center;margin:24px 0">
         <a href="https://app.raqmio.com/app/settings-plan" style="background:#2680EB;color:#fff;padding:12px 24px;border-radius:12px;text-decoration:none;font-weight:600">اختر خطة ←</a>
       </p>
       <p>مع تحياتنا،<br/>فريق رقيمو</p>`,
      'rtl',
    ),
  };
}

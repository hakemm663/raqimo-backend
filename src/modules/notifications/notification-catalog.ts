/**
 * Canonical notification catalog (bilingual, emoji-free).
 *
 * `NotificationType` is the client-facing union — the same set the mobile and
 * web apps switch on. Every piece of copy a user sees (pushed AND persisted to
 * the in-app feed) is built here so EN/AR stay in lock-step and no emoji ever
 * reaches a title or body. `stripEmoji` is also applied defensively at send
 * time, so even ad-hoc notifications from other modules are sanitised.
 */

import { money } from './notification-target';

export type NotificationType =
  | 'invoice_viewed'
  | 'payment_received'
  | 'overdue_alert'
  | 'installment_due'
  | 'subscription_activated'
  | 'account_health';

export const NOTIFICATION_TYPES: readonly NotificationType[] = [
  'invoice_viewed',
  'payment_received',
  'overdue_alert',
  'installment_due',
  'subscription_activated',
  'account_health',
];

export interface Bilingual {
  titleEn: string;
  titleAr: string;
  bodyEn: string;
  bodyAr: string;
}

/**
 * Remove emoji / pictographs / variation selectors while preserving Arabic
 * (U+0600–U+06FF) and typographic punctuation such as `·` and the minus `−`.
 */
const EMOJI_RE =
  /[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{2300}-\u{23FF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}]/gu;

export const stripEmoji = (s: string): string =>
  (s ?? '').replace(EMOJI_RE, '').replace(/[ \t]{2,}/g, ' ').trim();

export const sanitizeBilingual = (n: Bilingual): Bilingual => ({
  titleEn: stripEmoji(n.titleEn),
  titleAr: stripEmoji(n.titleAr),
  bodyEn: stripEmoji(n.bodyEn),
  bodyAr: stripEmoji(n.bodyAr),
});

// ─── Copy builders (one per canonical type) ──────────────────────────────────

export const catalog = {
  invoice_viewed: (p: { who: string; whoAr: string; invoiceNumber: string }): Bilingual => ({
    titleEn: 'Invoice viewed',
    titleAr: 'تمت مشاهدة الفاتورة',
    bodyEn: `${p.who} just opened invoice ${p.invoiceNumber}.`,
    bodyAr: `${p.whoAr} فتح الفاتورة ${p.invoiceNumber} الآن.`,
  }),

  payment_received: (p: { amount: number | string; currency: string; invoiceNumber: string }): Bilingual => ({
    titleEn: 'Payment received',
    titleAr: 'تم استلام دفعة',
    bodyEn: `${money(p.amount, p.currency)} received for invoice ${p.invoiceNumber}.`,
    bodyAr: `تم استلام ${money(p.amount, p.currency, true)} للفاتورة ${p.invoiceNumber}.`,
  }),

  overdue_alert: (p: { customerName: string; amountDue: number | string; currency: string; invoiceNumber: string }): Bilingual => ({
    titleEn: 'Invoice overdue',
    titleAr: 'فاتورة متأخرة',
    bodyEn: `${p.customerName} owes ${money(p.amountDue, p.currency)} (${p.invoiceNumber}).`,
    bodyAr: `${p.customerName} مدين بـ ${money(p.amountDue, p.currency, true)} (${p.invoiceNumber}).`,
  }),

  installment_due: (p: { amount: number | string; currency: string; dueDate: string; invoiceNumber: string }): Bilingual => ({
    titleEn: 'Payment due soon',
    titleAr: 'دفعة مستحقة قريباً',
    bodyEn: `${money(p.amount, p.currency)} due on ${p.dueDate} for invoice ${p.invoiceNumber}.`,
    bodyAr: `${money(p.amount, p.currency, true)} مستحقة بتاريخ ${p.dueDate} للفاتورة ${p.invoiceNumber}.`,
  }),

  subscription_activated: (p: { plan: string }): Bilingual => ({
    titleEn: 'Subscription activated',
    titleAr: 'تم تفعيل الاشتراك',
    bodyEn: `Your Raqimo ${p.plan} plan is now active. Welcome!`,
    bodyAr: `تم تفعيل خطة ${p.plan} بنجاح. أهلاً بك!`,
  }),

  account_health: (p: { percent: number; missingCount: number }): Bilingual => ({
    titleEn: 'Welcome to Raqimo',
    titleAr: 'أهلاً بك في رقيمو',
    bodyEn: `Your account is ${p.percent}% complete — ${p.missingCount} quick step(s) left to unlock everything.`,
    bodyAr: `اكتمل حسابك بنسبة ${p.percent}% — تبقّى ${p.missingCount} خطوة سريعة لتفعيل كل المزايا.`,
  }),
} satisfies Record<NotificationType, (p: any) => Bilingual>;

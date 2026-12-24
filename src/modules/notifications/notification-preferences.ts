import { BUSINESS_TZ } from '../../common/time/business-date';

/** The switches a person sees. Each covers several notification types. */
export const NOTIFICATION_GROUPS = ['money', 'orders', 'deliveries', 'tasks', 'team', 'customers', 'messages', 'stock', 'account'] as const;
export type NotificationGroup = (typeof NOTIFICATION_GROUPS)[number];

export interface NotificationPreferences { muted: NotificationGroup[]; quiet: { from: string; to: string } | null }

export const GROUP_LABELS: Record<NotificationGroup, { en: string; ar: string }> = {
  money: { en: 'Payments and invoices', ar: 'المدفوعات والفواتير' },
  orders: { en: 'Orders', ar: 'الطلبات' },
  deliveries: { en: 'Deliveries', ar: 'التوصيل' },
  tasks: { en: 'Tasks and projects', ar: 'المهام والمشاريع' },
  team: { en: 'Team and leave', ar: 'الفريق والإجازات' },
  customers: { en: 'Deals and follow-ups', ar: 'الصفقات والمتابعات' },
  messages: { en: 'Customer messages', ar: 'رسائل العملاء' },
  stock: { en: 'Low stock', ar: 'نقص المخزون' },
  account: { en: 'Account, plan and AI', ar: 'الحساب والباقة والذكاء' },
};

/** Order matters: "payment_link_paid" is money even though it starts from a deal. */
const RULES: Array<[RegExp, NotificationGroup]> = [
  [/^(invoice|payment|overdue|installment|budget|expense)/, 'money'],
  [/^order/, 'orders'],
  [/^deliver|^courier/, 'deliveries'],
  [/^(task|project)/, 'tasks'],
  [/^(leave|team)/, 'team'],
  [/^(deal|followup|lead|proposal)/, 'customers'],
  [/^(social|conversation|inbox|channel)/, 'messages'],
  [/^stock/, 'stock'],
];
export const groupOf = (type: string): NotificationGroup => RULES.find(([re]) => re.test(type))?.[1] ?? 'account';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Whatever is stored, a usable answer: unknown groups and broken hours are dropped. */
export function readPreferences(raw: unknown): NotificationPreferences {
  const r = (raw && typeof raw === 'object' ? raw : {}) as { muted?: unknown; quiet?: { from?: unknown; to?: unknown } | null };
  const muted = Array.isArray(r.muted) ? NOTIFICATION_GROUPS.filter((g) => (r.muted as unknown[]).includes(g)) : [];
  const { from, to } = r.quiet ?? {};
  const ok = typeof from === 'string' && typeof to === 'string' && HHMM.test(from) && HHMM.test(to) && from !== to;
  return { muted, quiet: ok ? { from: from as string, to: to as string } : null };
}

/** "22:00 to 08:00" crosses midnight; the hours are Cairo hours, like every business date. */
export function shouldPush(type: string, prefs: NotificationPreferences, now = new Date()): boolean {
  if (prefs.muted.includes(groupOf(type))) return false;
  if (!prefs.quiet) return true;
  const t = now.toLocaleTimeString('en-GB', { timeZone: BUSINESS_TZ, hour: '2-digit', minute: '2-digit', hour12: false });
  const { from, to } = prefs.quiet;
  return !(from < to ? t >= from && t < to : t >= from || t < to);
}

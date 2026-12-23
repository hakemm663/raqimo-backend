import { ENTITLEMENTS } from './plan-entitlements';

/** Prices in piastres (1 EGP = 100 pt). One place — a price never disagrees with itself. */
export const PLANS = {
  trial: {
    id: 'trial', nameEn: 'Free Trial', nameAr: 'تجربة مجانية', amountCents: 0,
    daysValid: 7, invoiceLimit: ENTITLEMENTS.trial.invoiceLimit, teamMembersLimit: ENTITLEMENTS.trial.teamMembersLimit,
    modules: ENTITLEMENTS.trial.modules,
    featuresEn: ['All Raqimo features for 7 days', 'No credit card required'],
    featuresAr: ['جميع ميزات رقيمو لمدة 7 أيام', 'لا حاجة لبطاقة ائتمان'],
  },
  starter: {
    id: 'starter', nameEn: 'Starter', nameAr: 'المبتدئ', amountCents: 79900,
    invoiceLimit: ENTITLEMENTS.starter.invoiceLimit, teamMembersLimit: ENTITLEMENTS.starter.teamMembersLimit,
    modules: ENTITLEMENTS.starter.modules,
    featuresEn: ['50 invoices a month', 'Up to 3 team members', 'Invoices, expenses, customers & products', 'Core reports', '30 Raqimo AI questions a day'],
    featuresAr: ['50 فاتورة شهريًا', 'حتى 3 أعضاء في الفريق', 'الفواتير والمصروفات والعملاء والمنتجات', 'التقارير الأساسية', '30 سؤالًا يوميًا لذكاء رقيمو'],
  },
  pro: {
    id: 'pro', nameEn: 'Pro', nameAr: 'برو', amountCents: 119900,
    invoiceLimit: ENTITLEMENTS.pro.invoiceLimit, teamMembersLimit: ENTITLEMENTS.pro.teamMembersLimit,
    modules: ENTITLEMENTS.pro.modules,
    featuresEn: ['Unlimited invoices', 'Up to 20 team members', 'Cashier screen, orders & stock', 'CRM, proposals, projects & deliveries', 'Attendance & leave', '300 Raqimo AI questions a day'],
    featuresAr: ['فواتير غير محدودة', 'حتى 20 عضوًا في الفريق', 'شاشة الكاشير والطلبات والمخزون', 'إدارة العملاء والعروض والمشاريع والتوصيل', 'الحضور والإجازات', '300 سؤال يوميًا لذكاء رقيمو'],
  },
  business: {
    id: 'business', nameEn: 'Business', nameAr: 'أعمال', amountCents: 299900,
    invoiceLimit: ENTITLEMENTS.business.invoiceLimit, teamMembersLimit: ENTITLEMENTS.business.teamMembersLimit,
    modules: ENTITLEMENTS.business.modules,
    featuresEn: ['Everything in Pro', 'Raqimo AI accountant & insights', 'Social inbox & marketing', 'Unlimited team members', '1,000 Raqimo AI questions a day'],
    featuresAr: ['كل مميزات برو', 'محاسب رقيمو الذكي والرؤى', 'صندوق الرسائل الاجتماعي والتسويق', 'أعضاء فريق بلا حدود', '1000 سؤال يوميًا لذكاء رقيمو'],
  },
} as const;

export type PlanId = keyof typeof PLANS;

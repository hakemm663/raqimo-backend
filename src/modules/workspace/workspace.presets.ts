import type { BusinessRole } from '../../common/decorators/roles.decorator';

/** Every module the clients know how to render. */
export const MODULES = [
  'dashboard', 'invoices', 'expenses', 'customers', 'products', 'proposals', 'crm', 'orders', 'pos', 'inventory', 'deliveries',
  'projects', 'tasks', 'team', 'attendance', 'reports', 'ai', 'social', 'settings',
] as const;
export type ModuleKey = (typeof MODULES)[number];

export const BUSINESS_TYPES = [
  'freelancer', 'agency', 'services', 'retail', 'pharmacy', 'furniture', 'restaurant', 'ecommerce', 'other',
] as const;
export type BusinessType = (typeof BUSINESS_TYPES)[number];

const CORE: ModuleKey[] = ['dashboard', 'invoices', 'expenses', 'customers', 'products', 'reports', 'ai', 'team', 'settings'];

/** What a new business of each type starts with (the owner can turn modules on/off). */
export const TYPE_PRESETS: Record<BusinessType, ModuleKey[]> = {
  freelancer: [...CORE, 'proposals', 'crm', 'projects', 'tasks'],
  agency:     [...CORE, 'proposals', 'crm', 'projects', 'tasks', 'attendance'],
  services:   [...CORE, 'proposals', 'crm', 'tasks', 'attendance'],
  retail:     [...CORE, 'orders', 'pos', 'inventory', 'deliveries', 'attendance', 'tasks'],
  pharmacy:   [...CORE, 'orders', 'pos', 'inventory', 'deliveries', 'attendance', 'tasks'],
  furniture:  [...CORE, 'proposals', 'crm', 'orders', 'inventory', 'deliveries', 'projects', 'tasks', 'attendance'],
  restaurant: [...CORE, 'orders', 'pos', 'inventory', 'deliveries', 'attendance', 'tasks'],
  ecommerce:  [...CORE, 'crm', 'orders', 'inventory', 'deliveries', 'tasks'],
  other:      [...CORE, 'crm', 'tasks'],
};

/** What each role can open. Mirrors the API's @Roles and RLS — clients use it to shape navigation. */
export const ROLE_MODULES: Record<BusinessRole, ModuleKey[]> = {
  owner:      [...MODULES],
  admin:      [...MODULES],
  accountant: ['dashboard', 'invoices', 'expenses', 'customers', 'products', 'proposals', 'crm', 'orders', 'inventory', 'deliveries', 'projects', 'tasks', 'attendance', 'reports', 'ai'],
  viewer:     ['dashboard', 'invoices', 'expenses', 'customers', 'products', 'proposals', 'crm', 'orders', 'inventory', 'deliveries', 'projects', 'tasks', 'attendance', 'reports', 'ai'],
  // Q9 (owner decision 4): sales takes buying hand-offs in the social inbox and follows the close to a paid
  // invoice / payment link — so it sees 'social' and reads 'invoices' (backend: GET /invoices* and the inbox
  // allow sales; invoice writes stay owner/admin/accountant, see ROLE_CAN_WRITE).
  sales:      ['customers', 'products', 'proposals', 'crm', 'orders', 'pos', 'deliveries', 'projects', 'tasks', 'attendance', 'invoices', 'social'],
  staff:      ['customers', 'products', 'orders', 'pos', 'inventory', 'deliveries', 'projects', 'tasks', 'attendance'],
  courier:    ['deliveries', 'tasks', 'attendance'],
  cashier:    ['customers', 'products', 'orders', 'pos', 'attendance'],
};

/** What the role may change inside a module it can open (UI hints only). */
export const ROLE_CAN_WRITE: Record<BusinessRole, ModuleKey[]> = {
  owner:      [...MODULES],
  admin:      [...MODULES],
  accountant: ['invoices', 'expenses', 'customers', 'products', 'proposals', 'tasks', 'attendance'],
  viewer:     ['tasks', 'attendance'],
  sales:      ['customers', 'proposals', 'crm', 'orders', 'pos', 'deliveries', 'tasks', 'attendance', 'social'],
  staff:      ['orders', 'pos', 'inventory', 'deliveries', 'tasks', 'attendance'],
  courier:    ['deliveries', 'tasks', 'attendance'],
  cashier:    ['customers', 'orders', 'pos', 'attendance'],
};

// ── Onboarding steps ─────────────────────────────────────────────────────────

export type StepKey =
  | 'business_profile' | 'first_product' | 'first_customer' | 'first_invoice'
  | 'first_proposal' | 'first_project' | 'first_order' | 'invite_team'
  | 'connect_channel' | 'configure_stock' | 'first_payment' | 'first_delivery';

export interface OnboardingStepConfig {
  key: StepKey;
  labelEn: string;
  labelAr: string;
  required: boolean;
  module?: ModuleKey;
}

const P = (key: StepKey, en: string, ar: string, required: boolean, mod?: ModuleKey): OnboardingStepConfig =>
  ({ key, labelEn: en, labelAr: ar, required, module: mod });

export const ONBOARDING_STEPS: Record<BusinessType | 'other', OnboardingStepConfig[]> = {
  freelancer: [
    P('business_profile', 'Complete your profile',               'أكمل ملفك التعريفي',            true),
    P('first_product',    'Add your services',                   'أضف خدماتك',                    true,  'products'),
    P('first_customer',   'Add your first client',               'أضف أول عميل',                  true,  'customers'),
    P('first_proposal',   'Create your first proposal',          'أنشئ أول عرض سعر',              false, 'proposals'),
    P('first_invoice',    'Send your first invoice',             'أرسل أول فاتورة',               false, 'invoices'),
    P('connect_channel',  'Connect a communication channel',     'ربط قناة تواصل',                false, 'social'),
  ],
  agency: [
    P('business_profile', 'Complete your profile',               'أكمل ملفك التعريفي',            true),
    P('first_product',    'Add your services',                   'أضف خدماتك',                    true,  'products'),
    P('first_customer',   'Add your first client',               'أضف أول عميل',                  true,  'customers'),
    P('invite_team',      'Invite your team',                    'ادعُ فريقك',                    false, 'team'),
    P('first_proposal',   'Create your first proposal',          'أنشئ أول عرض سعر',              false, 'proposals'),
    P('first_project',    'Create your first project',           'أنشئ أول مشروع',                false, 'projects'),
    P('connect_channel',  'Connect a communication channel',     'ربط قناة تواصل',                false, 'social'),
  ],
  services: [
    P('business_profile', 'Complete your profile',               'أكمل ملفك التعريفي',            true),
    P('first_product',    'Add your services',                   'أضف خدماتك',                    true,  'products'),
    P('first_customer',   'Add your first customer',             'أضف أول عميل',                  true,  'customers'),
    P('first_invoice',    'Send your first invoice',             'أرسل أول فاتورة',               false, 'invoices'),
    P('invite_team',      'Invite your team',                    'ادعُ فريقك',                    false, 'team'),
    P('connect_channel',  'Connect a communication channel',     'ربط قناة تواصل',                false, 'social'),
  ],
  retail: [
    P('business_profile', 'Complete your profile',               'أكمل ملفك التعريفي',            true),
    P('first_product',    'Add your products',                   'أضف منتجاتك',                   true,  'products'),
    P('configure_stock',  'Set up stock tracking',               'إعداد تتبع المخزون',             true,  'inventory'),
    P('first_customer',   'Add your first customer',             'أضف أول عميل',                  false, 'customers'),
    P('first_order',      'Create your first order',             'أنشئ أول طلب',                  true,  'orders'),
    P('first_payment',    'Record your first payment',           'سجّل أول دفعة',                 false, 'invoices'),
  ],
  pharmacy: [
    P('business_profile', 'Complete your pharmacy profile',      'أكمل ملف الصيدلية',             true),
    P('first_product',    'Add medicines to your catalog',       'أضف الأدوية لكتالوجك',          true,  'products'),
    P('configure_stock',  'Set up stock tracking',               'إعداد تتبع المخزون',             true,  'inventory'),
    P('first_customer',   'Add your first customer',             'أضف أول عميل',                  false, 'customers'),
    P('first_order',      'Process your first sale',             'أتمم أول عملية بيع',            true,  'orders'),
  ],
  furniture: [
    P('business_profile', 'Complete your showroom profile',      'أكمل ملف المعرض',               true),
    P('first_product',    'Add your furniture catalog',          'أضف كتالوج الأثاث',             true,  'products'),
    P('first_customer',   'Add your first client',               'أضف أول عميل',                  true,  'customers'),
    P('first_proposal',   'Create your first quotation',         'أنشئ أول عرض سعر',              true,  'proposals'),
    P('first_project',    'Create your first project',           'أنشئ أول مشروع',                false, 'projects'),
    P('first_delivery',   'Schedule your first delivery',        'جدول أول توصيل',                false, 'deliveries'),
  ],
  restaurant: [
    P('business_profile', 'Complete your restaurant profile',    'أكمل ملف المطعم',               true),
    P('first_product',    'Add your menu items',                 'أضف قائمة طعامك',               true,  'products'),
    P('configure_stock',  'Set up stock tracking',               'إعداد تتبع المخزون',             false, 'inventory'),
    P('first_order',      'Create your first order',             'أنشئ أول طلب',                  true,  'orders'),
    P('invite_team',      'Invite your staff',                   'ادعُ موظفيك',                   false, 'team'),
  ],
  ecommerce: [
    P('business_profile', 'Complete your store profile',         'أكمل ملف المتجر',               true),
    P('first_product',    'Add your products',                   'أضف منتجاتك',                   true,  'products'),
    P('configure_stock',  'Set up stock tracking',               'إعداد تتبع المخزون',             true,  'inventory'),
    P('first_order',      'Create your first order',             'أنشئ أول طلب',                  true,  'orders'),
    P('first_customer',   'Add your first customer',             'أضف أول عميل',                  false, 'customers'),
  ],
  other: [
    P('business_profile', 'Complete your profile',               'أكمل ملفك التعريفي',            true),
    P('first_customer',   'Add your first customer',             'أضف أول عميل',                  false, 'customers'),
    P('first_invoice',    'Send your first invoice',             'أرسل أول فاتورة',               false, 'invoices'),
  ],
};

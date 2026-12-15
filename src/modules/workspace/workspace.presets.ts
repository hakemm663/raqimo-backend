import type { BusinessRole } from '../../common/decorators/roles.decorator';

/** Every module the clients know how to render. */
export const MODULES = [
  'dashboard', 'invoices', 'expenses', 'customers', 'products', 'proposals', 'crm', 'orders', 'pos', 'inventory', 'deliveries',
  'projects', 'tasks', 'team', 'attendance', 'reports', 'ai', 'settings',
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
  agency: [...CORE, 'proposals', 'crm', 'projects', 'tasks', 'attendance'],
  services: [...CORE, 'proposals', 'crm', 'tasks', 'attendance'],
  retail: [...CORE, 'orders', 'pos', 'inventory', 'deliveries', 'attendance', 'tasks'],
  pharmacy: [...CORE, 'orders', 'pos', 'inventory', 'deliveries', 'attendance', 'tasks'],
  furniture: [...CORE, 'crm', 'orders', 'inventory', 'deliveries', 'projects', 'tasks', 'attendance'],
  restaurant: [...CORE, 'orders', 'pos', 'inventory', 'deliveries', 'attendance', 'tasks'],
  ecommerce: [...CORE, 'crm', 'orders', 'inventory', 'deliveries', 'tasks'],
  other: [...CORE, 'crm', 'tasks'],
};

/**
 * What each role can open. Mirrors the API's @Roles and the database RLS — the
 * clients use it to shape navigation; the server still enforces every call.
 */
export const ROLE_MODULES: Record<BusinessRole, ModuleKey[]> = {
  owner: [...MODULES],
  admin: [...MODULES],
  accountant: ['dashboard', 'invoices', 'expenses', 'customers', 'products', 'proposals', 'crm', 'orders', 'inventory', 'deliveries', 'projects', 'tasks', 'attendance', 'reports', 'ai'],
  viewer: ['dashboard', 'invoices', 'expenses', 'customers', 'products', 'proposals', 'crm', 'orders', 'inventory', 'deliveries', 'projects', 'tasks', 'attendance', 'reports', 'ai'],
  sales: ['customers', 'products', 'proposals', 'crm', 'orders', 'pos', 'deliveries', 'projects', 'tasks', 'attendance'],
  staff: ['customers', 'products', 'orders', 'pos', 'inventory', 'deliveries', 'projects', 'tasks', 'attendance'],
  courier: ['deliveries', 'tasks', 'attendance'],
};

/** What the role may change inside a module it can open (UI hints only). */
export const ROLE_CAN_WRITE: Record<BusinessRole, ModuleKey[]> = {
  owner: [...MODULES],
  admin: [...MODULES],
  accountant: ['invoices', 'expenses', 'customers', 'products', 'proposals', 'tasks', 'attendance'],
  viewer: ['tasks', 'attendance'],
  sales: ['customers', 'proposals', 'crm', 'orders', 'pos', 'deliveries', 'tasks', 'attendance'],
  staff: ['orders', 'pos', 'inventory', 'deliveries', 'tasks', 'attendance'],
  courier: ['deliveries', 'tasks', 'attendance'],
};

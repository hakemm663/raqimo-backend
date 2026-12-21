import type { ModuleKey } from '../workspace/workspace.presets';

/**
 * What each plan includes: modules, invoices a month, team logins.
 *
 * The ONE source the API answers from (/billing/access, /invoices/quota,
 * invoice creation, team invites, /workspace/context). The database trigger
 * behind invoice creation (`invoice_quota`) is the backstop and uses the same
 * numbers (free 10, starter 50, the rest unlimited).
 *
 * Plans that are not bought keep working instead of locking anyone out:
 * - `free` is the legacy plan some early accounts still carry;
 * - `expired` (a trial or subscription that ended) falls back to the Free
 *   allowance. Existing records stay readable everywhere — the UI shows an
 *   upgrade prompt on modules outside the plan instead of hiding them.
 */
export const STARTER_MODULES: ModuleKey[] = [
  'dashboard', 'invoices', 'expenses', 'customers', 'products', 'tasks', 'team', 'reports', 'settings',
];
export const PRO_MODULES: ModuleKey[] = [
  'dashboard', 'invoices', 'expenses', 'customers', 'products', 'proposals', 'crm', 'orders', 'pos',
  'inventory', 'deliveries', 'projects', 'tasks', 'team', 'attendance', 'reports', 'settings',
];
export const ALL_MODULES: ModuleKey[] = [
  'dashboard', 'invoices', 'expenses', 'customers', 'products', 'proposals', 'crm', 'orders', 'pos',
  'inventory', 'deliveries', 'projects', 'tasks', 'team', 'attendance', 'reports', 'ai', 'social', 'settings',
];
/** Free / expired: the money basics. 'ai' stays on — its own daily question allowance applies. */
export const FREE_MODULES: ModuleKey[] = [...STARTER_MODULES, 'ai'];

export interface Entitlement {
  /** Modules the plan includes. */
  modules: readonly ModuleKey[];
  /** Invoices per monthly window; null = unlimited. */
  invoiceLimit: number | null;
  /** Team members with a login, not counting the owner; null = unlimited. */
  teamMembersLimit: number | null;
}

export const ENTITLEMENTS: Record<'trial' | 'starter' | 'pro' | 'business' | 'free' | 'expired', Entitlement> = {
  trial:    { modules: ALL_MODULES,     invoiceLimit: null, teamMembersLimit: null },
  starter:  { modules: STARTER_MODULES, invoiceLimit: 50,   teamMembersLimit: 3 },
  pro:      { modules: PRO_MODULES,     invoiceLimit: null, teamMembersLimit: 20 },
  business: { modules: ALL_MODULES,     invoiceLimit: null, teamMembersLimit: null },
  free:     { modules: FREE_MODULES,    invoiceLimit: 10,   teamMembersLimit: 1 },
  expired:  { modules: FREE_MODULES,    invoiceLimit: 10,   teamMembersLimit: 1 },
};

export type EntitledPlan = keyof typeof ENTITLEMENTS;

/** The entitlement for a plan id from the database; anything unknown is treated as expired. */
export function entitlementFor(plan: string | null | undefined): Entitlement & { plan: EntitledPlan } {
  const key = (plan && plan in ENTITLEMENTS ? plan : 'expired') as EntitledPlan;
  return { plan: key, ...ENTITLEMENTS[key] };
}

/** Modules switched on for the business (and open to the role) that the plan does not include. */
export function lockedModules(enabled: readonly string[], plan: string | null | undefined): string[] {
  const included = new Set<string>(entitlementFor(plan).modules);
  // Settings and the dashboard are never locked.
  return enabled.filter((m) => !included.has(m) && m !== 'settings' && m !== 'dashboard');
}

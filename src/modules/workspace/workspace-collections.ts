import type { BusinessRole } from '../../common/decorators/roles.decorator';

/**
 * Who may read / write each legacy workspace collection (G2, A10).
 *
 * MUST match `public.workspace_collection_roles()` in
 * supabase/migrations/20261222001200_workspace_collections_rls.sql — the database is the real gate (RLS + workspace_save);
 * this copy lets the API answer 403 with a clear code before it reaches the DB. workspace-collections.spec.ts parses the
 * migration and fails if the two drift.
 *
 * Rules:
 *  - owner and admin can read and write every collection;
 *  - write roles are always a subset of read roles (an UPDATE under RLS needs the row to be visible);
 *  - a collection not listed here (a new key, a typo, an old key) is owner/admin only — default deny;
 *  - 'cashier' passes wherever 'staff' is listed (same as has_business_role()).
 */
export type CollectionAccess = { read: readonly BusinessRole[]; write: readonly BusinessRole[] };

const MANAGERS = ['owner', 'admin'] as const;
const ALL_MEMBERS = ['owner', 'admin', 'accountant', 'viewer', 'sales', 'staff', 'courier', 'cashier'] as const;
const CRM_READ = ['owner', 'admin', 'accountant', 'viewer', 'sales'] as const;
const CRM_WRITE = ['owner', 'admin', 'sales'] as const;
const OPS_READ = ['owner', 'admin', 'accountant', 'viewer', 'sales', 'staff'] as const;
const OPS_WRITE = ['owner', 'admin', 'sales', 'staff'] as const;

const ONLY_MANAGERS: CollectionAccess = { read: MANAGERS, write: MANAGERS };

export const COLLECTION_ACCESS: Readonly<Record<string, CollectionAccess>> = Object.freeze({
  // Business name/currency shown in the header for everyone; edited by managers only.
  businessProfile: { read: ALL_MEMBERS, write: MANAGERS },
  // CRM (same people as the /crm API: viewer+ ladder and sales).
  companies: { read: CRM_READ, write: CRM_WRITE },
  contacts: { read: CRM_READ, write: CRM_WRITE },
  leads: { read: CRM_READ, write: CRM_WRITE },
  deals: { read: CRM_READ, write: CRM_WRITE },
  activities: { read: CRM_READ, write: CRM_WRITE },
  savedLeadFilters: { read: CRM_READ, write: CRM_WRITE },
  // Social inbox / publishing (sales works the inbox).
  socialAccounts: { read: CRM_READ, write: MANAGERS },
  whatsappTemplates: { read: CRM_READ, write: MANAGERS },
  conversations: { read: CRM_READ, write: CRM_WRITE },
  messages: { read: CRM_READ, write: CRM_WRITE },
  socialCampaigns: { read: CRM_READ, write: CRM_WRITE },
  socialPosts: { read: CRM_READ, write: CRM_WRITE },
  reminderRules: { read: CRM_READ, write: MANAGERS },
  // Operations (stock staff and the register).
  catalog: { read: OPS_READ, write: OPS_WRITE },
  warehouses: { read: OPS_READ, write: OPS_WRITE },
  inventory: { read: OPS_READ, write: OPS_WRITE },
  stockMovements: { read: OPS_READ, write: OPS_WRITE },
  orders: { read: OPS_READ, write: OPS_WRITE },
  deliveries: { read: [...OPS_READ, 'courier'], write: [...OPS_WRITE, 'courier'] },
  // Everything else is owner/admin only: team (emails), employees and all HR, audit trail, AI providers/agents,
  // integrations/webhooks/REST configs, and the frozen pre-/work copies (projects, tasks, milestones, comments).
});

export function collectionAccess(collection: string): CollectionAccess {
  return Object.prototype.hasOwnProperty.call(COLLECTION_ACCESS, collection) ? COLLECTION_ACCESS[collection] : ONLY_MANAGERS;
}

function allowed(list: readonly BusinessRole[], role: BusinessRole | null | undefined): boolean {
  if (!role) return false;
  return list.includes(role) || (role === 'cashier' && list.includes('staff'));
}

export const canReadCollection = (collection: string, role: BusinessRole | null | undefined) => allowed(collectionAccess(collection).read, role);
export const canWriteCollection = (collection: string, role: BusinessRole | null | undefined) => allowed(collectionAccess(collection).write, role);

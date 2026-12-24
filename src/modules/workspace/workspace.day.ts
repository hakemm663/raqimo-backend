import type { BusinessRole } from '../../common/decorators/roles.decorator';
import { EMPLOYEE_ROLES } from '../../common/decorators/roles.decorator';
import { ROLE_CAN_WRITE, type BusinessType, type ModuleKey } from './workspace.presets';

/**
 * What matters today, by business type and role. One place, so the phone and the
 * web never disagree about what a restaurant owner or a cashier sees first.
 */
export interface Label { en: string; ar: string }
const L = (en: string, ar: string): Label => ({ en, ar });

// ── Words ────────────────────────────────────────────────────────────────────
export interface Words { customers: Label; product: Label; products: Label; orders: Label }
const WORDS: Words = { customers: L('Customers', 'العملاء'), product: L('Product', 'منتج'), products: L('Products', 'المنتجات'), orders: L('Orders', 'الطلبات') };
const CLIENT_WORDS: Words = { ...WORDS, customers: L('Clients', 'العملاء'), product: L('Service', 'خدمة'), products: L('Services', 'الخدمات') };
const TYPE_WORDS: Partial<Record<BusinessType, Words>> = {
  freelancer: CLIENT_WORDS, agency: CLIENT_WORDS, services: CLIENT_WORDS,
  pharmacy: { ...WORDS, product: L('Item', 'صنف'), products: L('Medicines & items', 'الأدوية والأصناف'), orders: L('Sales', 'المبيعات') },
  furniture: { ...WORDS, products: L('Catalog', 'الكتالوج') },
  restaurant: { ...WORDS, product: L('Menu item', 'صنف'), products: L('Menu', 'قائمة الطعام') },
};
export const wordsFor = (type: BusinessType): Words => TYPE_WORDS[type] ?? WORDS;

// ── Tiles ────────────────────────────────────────────────────────────────────
export type TileId = 'sales' | 'received' | 'spent' | 'orders' | 'deliveries' | 'stock' | 'followups' | 'deals' | 'tasks' | 'leave';
interface TileDef { label: Label; route: string; module?: ModuleKey; money?: 'invoiced' | 'collected' | 'expenses'; counter?: string }
export const TILES: Record<TileId, TileDef> = {
  sales: { label: L('Sales today', 'مبيعات اليوم'), route: 'invoices', money: 'invoiced' },
  received: { label: L('Received today', 'المحصّل اليوم'), route: 'invoices', money: 'collected' },
  spent: { label: L('Spent today', 'مصروف اليوم'), route: 'expenses', money: 'expenses' },
  orders: { label: L('To prepare', 'بانتظار التجهيز'), route: 'orders', module: 'orders', counter: 'ordersToFulfil' },
  deliveries: { label: L('On the road', 'توصيلات جارية'), route: 'deliveries', module: 'deliveries', counter: 'activeDeliveries' },
  stock: { label: L('Low stock', 'مخزون منخفض'), route: 'inventory', module: 'inventory', counter: 'lowStock' },
  followups: { label: L('Follow-ups due', 'متابعات مستحقة'), route: 'followups', module: 'crm', counter: 'followUpsDue' },
  deals: { label: L('Open deals', 'صفقات مفتوحة'), route: 'crm', module: 'crm', counter: 'openDeals' },
  tasks: { label: L('My open tasks', 'مهامي المفتوحة'), route: 'tasks', module: 'tasks', counter: 'myOpenTasks' },
  leave: { label: L('Leave to decide', 'إجازات تنتظر قرارك'), route: 'leave', counter: 'pendingLeave' },
};
/** Same order as the web overview (raqimo-web `features/verticals/dashboard.ts`). */
const OWNER_TILES: Record<BusinessType, TileId[]> = {
  retail:     ['sales', 'received', 'orders', 'stock', 'deliveries', 'leave'],
  pharmacy:   ['sales', 'received', 'stock', 'orders', 'deliveries', 'leave'],
  restaurant: ['sales', 'orders', 'deliveries', 'stock', 'spent', 'leave'],
  ecommerce:  ['sales', 'orders', 'deliveries', 'stock', 'received', 'followups'],
  furniture:  ['received', 'orders', 'deliveries', 'followups', 'deals', 'stock'],
  agency:     ['received', 'deals', 'followups', 'tasks', 'spent', 'leave'],
  services:   ['received', 'sales', 'followups', 'tasks', 'spent', 'leave'],
  freelancer: ['received', 'sales', 'followups', 'tasks', 'spent'],
  other:      ['sales', 'received', 'spent', 'followups', 'orders', 'tasks'],
};
const ROLE_TILES: Partial<Record<BusinessRole, TileId[]>> = {
  sales: ['followups', 'deals', 'orders', 'tasks'],
  staff: ['orders', 'stock', 'tasks', 'deliveries'],
  cashier: ['orders'],
  courier: ['deliveries', 'tasks'],
};
export const isEmployee = (role: BusinessRole) => (EMPLOYEE_ROLES as readonly string[]).includes(role);

export function tilesFor(type: BusinessType, role: BusinessRole, modules: readonly ModuleKey[]): TileId[] {
  const manager = role === 'owner' || role === 'admin';
  return (ROLE_TILES[role] ?? OWNER_TILES[type]).filter((id) => {
    const t = TILES[id];
    if (t.money && isEmployee(role)) return false; // money is never an employee's tile
    if (id === 'leave' && !manager) return false;
    return !t.module || modules.includes(t.module);
  });
}

// ── The buttons a thumb needs ────────────────────────────────────────────────
export type ActionId =
  | 'sell' | 'new_invoice' | 'new_expense' | 'new_order' | 'new_proposal' | 'new_lead' | 'new_customer' | 'new_task' | 'receive_stock';
export const ACTIONS: Record<ActionId, { label: Label; module: ModuleKey }> = {
  sell: { label: L('Sell', 'بيع'), module: 'pos' },
  new_invoice: { label: L('Invoice', 'فاتورة'), module: 'invoices' },
  new_expense: { label: L('Expense', 'مصروف'), module: 'expenses' },
  new_order: { label: L('Order', 'طلب'), module: 'orders' },
  new_proposal: { label: L('Quote', 'عرض سعر'), module: 'proposals' },
  new_lead: { label: L('Lead', 'عميل محتمل'), module: 'crm' },
  new_customer: { label: L('Customer', 'عميل'), module: 'customers' },
  new_task: { label: L('Task', 'مهمة'), module: 'tasks' },
  receive_stock: { label: L('Receive stock', 'استلام بضاعة'), module: 'inventory' },
};
const SHOP: ActionId[] = ['sell', 'new_order', 'receive_stock', 'new_expense', 'new_invoice'];
const STUDIO: ActionId[] = ['new_invoice', 'new_proposal', 'new_lead', 'new_task', 'new_expense'];
const TYPE_ACTIONS: Record<BusinessType, ActionId[]> = {
  retail: SHOP, pharmacy: SHOP, restaurant: SHOP,
  ecommerce: ['new_order', 'receive_stock', 'new_invoice', 'new_expense', 'new_customer'],
  furniture: ['new_proposal', 'new_order', 'new_invoice', 'new_expense', 'new_lead'],
  agency: STUDIO, services: STUDIO, freelancer: STUDIO,
  other: ['new_invoice', 'new_customer', 'new_expense', 'new_lead', 'new_task'],
};
const ROLE_ACTIONS: Partial<Record<BusinessRole, ActionId[]>> = {
  accountant: ['new_invoice', 'new_expense', 'new_customer', 'new_proposal'],
  sales: ['new_lead', 'new_proposal', 'new_order', 'new_customer'],
  staff: ['receive_stock', 'new_order', 'new_task'],
  cashier: ['sell', 'new_customer'],
  courier: [], viewer: [],
};
/** At most four, and only what this person may really save. */
export function actionsFor(type: BusinessType, role: BusinessRole, modules: readonly ModuleKey[]): ActionId[] {
  return (ROLE_ACTIONS[role] ?? TYPE_ACTIONS[type])
    .filter((a) => modules.includes(ACTIONS[a].module) && ROLE_CAN_WRITE[role].includes(ACTIONS[a].module)).slice(0, 4);
}

// ── The courier's next stop ──────────────────────────────────────────────────
const STOP_RANK: Record<string, number> = { in_transit: 0, picked_up: 1, assigned: 2 };
/** The one already on the road, then the oldest. */
export function nextStop<T extends { status: string; created_at?: string }>(rows: T[]): T | null {
  return [...rows].filter((r) => r.status in STOP_RANK)
    .sort((a, b) => STOP_RANK[a.status] - STOP_RANK[b.status] || String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')))[0] ?? null;
}

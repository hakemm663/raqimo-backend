/**
 * Where a tapped notification opens. One place for web and mobile: `route` is the
 * screen name both clients know, `url` is the web path for that screen.
 */
const SECTION: Record<string, string> = {
  invoices: 'invoices', orders: 'ops-orders', deliveries: 'ops-deliveries', tasks: 'tasks-my', projects: 'tasks-projects',
  leave: 'hr-leave', crm: 'crm-deals', leads: 'crm-leads', followups: 'crm-followups', inventory: 'ops-inventory',
  proposals: 'proposals', expenses: 'expenses', budgets: 'expenses', billing: 'settings-plan',
  social: 'social-inbox', 'social-publishing': 'social-publishing',
};

/** Older types carry no route: the type says which screen deals with it. */
function routeOf(type: string, data: Record<string, string | undefined>): string {
  if (data.route) return data.route;
  if (data.invoice_id || data.invoiceId || /invoice|payment|overdue|installment/.test(type)) return 'invoices';
  if (type.startsWith('subscription') || type.startsWith('trial')) return 'billing';
  if (type.startsWith('social')) return 'social';
  return 'home';
}

export function withTarget(data: Record<string, string | undefined>): Record<string, string> {
  const type = data.type ?? 'general';
  const route = routeOf(type, data);
  const invoiceId = data.invoice_id ?? data.invoiceId;
  const section = SECTION[route];
  const url = `/app${section ? `/${section}` : ''}${route === 'invoices' && invoiceId ? `?invoice=${encodeURIComponent(invoiceId)}` : ''}`;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...data, ...(invoiceId ? { invoice_id: invoiceId } : {}), type, route, url })) {
    if (v !== undefined && v !== null) out[k] = String(v);
  }
  return out;
}

/** "66,650 EGP" / "66,650 ج.م": amounts a person can read at a glance. */
export function money(amount: number | string, currency: string, ar = false): string {
  const n = Number(amount);
  const text = Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: 2 }) : String(amount);
  return ar ? `${text} ${currency === 'EGP' ? 'ج.م' : currency}` : `${currency} ${text}`;
}

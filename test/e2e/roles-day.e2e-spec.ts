/**
 * One working day at an exporter, played by every role against the real API and
 * the real database rules: what each person needs works, what they must not see
 * is refused, and what they do reaches the owner.
 */
import type { Server } from 'node:http';
import { execFileSync } from 'node:child_process';
import { describeStack } from '../support/stack';
import { bootRealApp, BootedRealApp } from '../bootstrap/test-app';
import { startJwksServer, stopJwksServer, bearer } from '../auth/test-auth';
import { TEST_DATABASE_URL } from '../seed/seed-loader';
import { ROLE_MODULES, type ModuleKey } from '../../src/modules/workspace/workspace.presets';
import { addDays, businessToday } from '../../src/common/time/business-date';

const BIZ = 'b5000000-0000-4000-8000-000000000005';
const ROLES = ['owner', 'admin', 'accountant', 'viewer', 'sales', 'staff', 'courier', 'cashier'] as const;
type Role = (typeof ROLES)[number];
const uid = (r: Role) => `0e000000-0000-4000-8000-00000000000${ROLES.indexOf(r) + 1}`;
const empId = (r: Role) => `ee000000-0000-4000-8000-00000000000${ROLES.indexOf(r) + 1}`;
const sql = (q: string) => execFileSync('psql', [TEST_DATABASE_URL, '-v', 'ON_ERROR_STOP=1', '-Atqc', q], { stdio: 'pipe' }).toString().trim();
const wipe = () => sql(`set session_replication_role = replica;
  do $$ declare t text; begin for t in select c.table_name from information_schema.columns c join information_schema.tables x using (table_schema, table_name)
    where c.table_schema='public' and c.column_name='business_id' and x.table_type='BASE TABLE' loop execute format('delete from public.%I where business_id = %L', t, '${BIZ}'); end loop; end $$;
  delete from public.businesses where id='${BIZ}'; delete from public.profiles where id::text like '0e000000-0000-4000-8000-%'; delete from auth.users where id::text like '0e000000-0000-4000-8000-%';`);

/** The first screen of each module: opening the page must work for every role that has it in the menu. */
const PAGE: Partial<Record<ModuleKey, string>> = {
  dashboard: '/reports/home', invoices: '/invoices', expenses: '/expenses', customers: '/customers', products: '/products', proposals: '/proposals',
  crm: '/crm/overview', orders: '/commerce/orders', pos: '/commerce/pos/shift', inventory: '/commerce/stock/movements', deliveries: '/deliveries',
  projects: '/work/projects', tasks: '/work/tasks', attendance: '/hr/attendance/today', reports: '/reports/profit-loss', social: '/social/conversations',
};

describeStack('a working day, role by role', () => {
  let app: BootedRealApp;
  let jwks: Server | undefined;
  const token = {} as Record<Role, string>;
  const call = async (r: Role, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${app.api}${path}`, { method, headers: { Authorization: token[r], 'x-business-id': BIZ, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const json: any = await res.json().catch(() => null);
    return { status: res.status, body: json?.data ?? json, raw: json };
  };
  const ok = async (r: Role, method: string, path: string, body?: unknown) => {
    const x = await call(r, method, path, body);
    if (x.status >= 300) throw new Error(`${r} ${method} ${path} → ${x.status} ${JSON.stringify(x.raw)}`);
    return x.body;
  };

  beforeAll(async () => {
    jwks = await startJwksServer();
    wipe();
    sql(`insert into auth.users (id, email) values ${ROLES.map((r) => `('${uid(r)}','${r}@exporter.test')`).join(',')};
      insert into public.businesses (id, owner_id, name, default_currency, default_vat_rate) values ('${BIZ}','${uid('owner')}','Exporter (test)','EGP',0);
      insert into public.business_members (business_id, user_id, role) values ${ROLES.slice(1).map((r) => `('${BIZ}','${uid(r)}','${r}')`).join(',')};
      insert into public.employees (id, business_id, user_id, full_name, email, access_role, base_salary, job_title) values ${ROLES.slice(1).map((r) => `('${empId(r)}','${BIZ}','${uid(r)}','${r} person','${r}@exporter.test','${r}',10000,'${r}')`).join(',')};`);
    for (const r of ROLES) token[r] = await bearer({ sub: uid(r), email: `${r}@exporter.test` });
    app = await bootRealApp();
  });
  afterAll(async () => { await app?.close(); await stopJwksServer(jwks); wipe(); });

  it.each(ROLES)('%s: every page in the menu opens', async (r) => {
    expect((await ok(r, 'GET', '/workspace/context')).me.role).toBe(r);
    const broken: string[] = [];
    for (const m of ROLE_MODULES[r]) if (PAGE[m]) { const x = await call(r, 'GET', PAGE[m]!); if (x.status !== 200) broken.push(`${m} ${PAGE[m]} ${x.status}`); }
    expect(broken).toEqual([]);
  });

  it('money and salaries stay with the people who need them', async () => {
    const refused: Record<string, Role[]> = {
      '/reports/profit-loss': ['sales', 'staff', 'courier', 'cashier'], '/expenses': ['sales', 'staff', 'courier', 'cashier'], '/payments': ['staff', 'courier', 'cashier'],
      '/hr/payroll/summary': ['accountant', 'viewer', 'sales', 'staff', 'courier', 'cashier'], '/recurring-expenses': ['sales', 'staff', 'courier', 'cashier'], '/invoices': ['courier'],
    };
    const leaks: string[] = [];
    for (const [path, roles] of Object.entries(refused)) for (const r of roles) { const s = (await call(r, 'GET', path)).status; if (s !== 403) leaks.push(`${r} ${path} ${s}`); }
    sql(`update public.businesses set bank_iban='EG00TEST', bank_account_number='123' where id='${BIZ}'`);
    for (const r of ROLES) for (const path of ['/businesses', `/businesses/${BIZ}`]) {
      const x = await ok(r, 'GET', path);
      const biz = Array.isArray(x) ? x.find((b: any) => b.id === BIZ) : x;
      expect([r, biz.name, biz.bank_iban]).toEqual([r, 'Exporter (test)', ['sales', 'staff', 'courier', 'cashier'].includes(r) ? null : 'EG00TEST']);
    }
    expect(leaks).toEqual([]);
  });

  it('bank details: saved by the owner, printed by sales, unreadable straight from the database', async () => {
    const saved = await ok('owner', 'PATCH', `/businesses/${BIZ}`, { bankIban: 'EG11NEW' });
    expect(saved.bank_iban).toBe('EG11NEW');
    expect((await ok('owner', 'GET', '/notifications/account-health')).missing.map((m: any) => m.key)).not.toContain('payment_method');
    const direct = async (r: Role, cols: string) => (await fetch(`${process.env.SUPABASE_URL}/rest/v1/businesses?select=${cols}`, {
      headers: { Authorization: token[r], apikey: process.env.SUPABASE_ANON_KEY! } })).status;
    for (const r of ROLES) expect([r, await direct(r, 'id,name'), await direct(r, 'bank_iban'), await direct(r, '*')]).toEqual([r, 200, 403, 403]);
  });

  it('sales wins a deal, the accountant invoices and collects, the owner sees profit', async () => {
    const c = await ok('sales', 'POST', '/customers', { name: 'Gulf Fresh', email: 'buyer@example.com' });
    const d = await ok('sales', 'POST', '/crm/deals', { title: '100 cartons', customerId: c.id, value: 40000 });
    await ok('sales', 'POST', `/crm/deals/${d.id}/stage`, { stage: 'won' });
    expect((await call('sales', 'POST', '/invoices', { customerId: c.id, items: [{ description: 'x', quantity: 1, unitPrice: 1 }] })).status).toBe(403);
    const inv = await ok('accountant', 'POST', '/invoices', { customerId: c.id, items: [{ description: 'Orange 15 kg', quantity: 100, unitPrice: 400 }] });
    const id = inv.id ?? inv.invoice?.id;
    await ok('accountant', 'POST', `/invoices/${id}/shared`, { channel: 'manual' });
    await ok('accountant', 'POST', `/invoices/${id}/pay`, { amount: 30000, method: 'bank_transfer' });
    expect((await call('accountant', 'POST', `/invoices/${id}/pay`, { amount: 10001, method: 'cash' })).status).toBe(400);
    await ok('accountant', 'POST', '/expenses', { amount: 5000, category: 'Freight' });
    await ok('admin', 'POST', '/hr/payroll/pay', { month: businessToday().slice(0, 7), paidAt: businessToday(), lines: [{ employeeId: empId('staff'), gross: 9000, deductions: 500 }] });
    const pl = await ok('owner', 'GET', '/reports/profit-loss?period=month');
    expect([pl.revenue.net, pl.expenses.total, pl.operating_profit]).toEqual([40000, 13500, 26500]);
    expect((await ok('sales', 'GET', `/invoices/${id}`)).status ?? 'x').toBeTruthy();
  });

  it('stock: refused when short, moved once when sold, delivered by the courier', async () => {
    const p = await ok('admin', 'POST', '/products', { name: 'Potato 10 kg', unitPrice: 200, unit: 'carton', trackStock: true });
    await ok('staff', 'POST', '/commerce/stock/movements', { productId: p.id, qtyChange: 50, reason: 'purchase' });
    expect((await call('courier', 'POST', '/commerce/stock/movements', { productId: p.id, qtyChange: 5, reason: 'purchase' })).status).toBe(403);
    const line = (quantity: number) => ({ items: [{ productId: p.id, description: 'Potato 10 kg', quantity, unitPrice: 200 }] });
    const before = (await ok('staff', 'GET', '/commerce/orders')).length;
    expect((await call('sales', 'POST', '/commerce/orders', line(60))).status).toBe(409);
    expect((await ok('staff', 'GET', '/commerce/orders')).length).toBe(before);
    const o = await ok('sales', 'POST', '/commerce/orders', line(20));
    expect(Number((await ok('staff', 'GET', `/products/${p.id}`)).stock_qty)).toBe(30);
    const del = await ok('staff', 'POST', '/deliveries', { orderId: o.id, address: 'Minya', recipientName: 'Buyer', recipientPhone: '01000000000' });
    await ok('staff', 'POST', `/deliveries/${del.id}/assign`, { courierUserId: uid('courier') });
    expect((await ok('courier', 'GET', '/deliveries')).map((x: any) => x.id)).toContain(del.id);
    for (const status of ['picked_up', 'in_transit', 'delivered']) await ok('courier', 'POST', `/deliveries/${del.id}/progress`, { status });
    expect((await ok('owner', 'GET', '/deliveries?status=delivered')).find((x: any) => x.id === del.id)?.status).toBe('delivered');
    expect((await ok('owner', 'GET', `/commerce/orders/${o.id}`)).status).toBe('delivered');
  });

  it('a task reaches the person, and their progress reaches the owner', async () => {
    const task = await ok('admin', 'POST', '/work/tasks', { title: 'Count the cold store', assigneeUserId: uid('staff'), dueDate: addDays(businessToday(), 1), priority: 'high' });
    expect((await ok('staff', 'GET', '/work/tasks')).map((x: any) => x.id)).toContain(task.id);
    await ok('staff', 'POST', `/work/tasks/${task.id}/move`, { status: 'done', index: 0 });
    expect((await ok('owner', 'GET', `/work/tasks/${task.id}`)).status).toBe('done');
  });

  it.each(['accountant', 'viewer', 'sales', 'staff', 'courier', 'cashier'] as Role[])('%s: clocks in, asks for leave, sees only their own file, changes nothing in it', async (r) => {
    await ok(r, 'POST', '/hr/attendance/clock-in', {});
    const seen = await ok('owner', 'GET', '/hr/attendance');
    expect(seen.map((x: any) => x.user_id ?? x.userId)).toContain(uid(r));
    const leave = await ok(r, 'POST', '/hr/leave', { kind: 'annual', startDate: addDays(businessToday(), 10), endDate: addDays(businessToday(), 11) });
    expect((await call(r, 'POST', `/hr/leave/${leave.id}/decision`, { decision: 'approved' })).status).toBe(403);
    await ok('admin', 'POST', `/hr/leave/${leave.id}/decision`, { decision: 'approved' });
    expect((await ok(r, 'GET', '/hr/leave')).every((x: any) => (x.user_id ?? x.userId) === uid(r))).toBe(true);
    const me = await ok(r, 'GET', '/hr/employees/me');
    expect((me.employee ?? me).id).toBe(empId(r));
    const others = await call(r, 'GET', '/hr/employees');
    if (others.status === 200) expect((others.body as any[]).filter((e) => e.id !== empId(r) && (e.base_salary ?? e.baseSalary) != null)).toEqual([]);
    expect((await call(r, 'PATCH', `/hr/employees/${empId(r)}`, { baseSalary: 99999 })).status).toBe(403);
    expect((await call(r, 'POST', `/hr/employees/${empId(r)}/documents`, { title: 'x', category: 'contract', storagePath: 'x' })).status).toBe(403);
    const other: Role = r === 'staff' ? 'sales' : 'staff';
    const slips = await call(r, 'GET', `/hr/employees/${empId(other)}/payslips`);
    expect(slips.status === 200 ? slips.body : []).toEqual([]);
    const docs = await call(r, 'GET', `/hr/employees/${empId(other)}/documents`);
    expect(docs.status === 200 ? docs.body : []).toEqual([]);
    await ok(r, 'POST', '/hr/attendance/clock-out');
  });

  it('work modes: on-site needs the workplace, remote never asks where you are, breaks and a second session add up', async () => {
    await ok('owner', 'PATCH', '/workspace/profile', { geofenceLat: 30.05, geofenceLng: 31.23, geofenceRadiusM: 150 });
    const again = (r: Role, body: object) => call(r, 'POST', '/hr/attendance/clock-in', body);
    expect((await again('staff', {})).status).toBe(400);
    expect((await again('staff', { lat: 30.2, lng: 31.4 })).status).toBe(403);
    expect((await again('staff', { mode: 'remote' })).status).toBe(403);
    expect((await call('staff', 'PATCH', `/hr/employees/${empId('staff')}`, { workMode: 'remote' })).status).toBe(403);

    await ok('admin', 'PATCH', `/hr/employees/${empId('staff')}`, { workMode: 'hybrid' });
    await ok('staff', 'POST', '/hr/attendance/clock-in', { mode: 'remote' });
    expect((await again('staff', { mode: 'remote' })).status).toBe(409);
    expect((await ok('staff', 'POST', '/hr/attendance/break', { kind: 'lunch' })).currentBreak.kind).toBe('lunch');
    expect((await call('staff', 'POST', '/hr/attendance/break', { kind: 'short' })).status).toBe(409);
    expect((await ok('staff', 'POST', '/hr/attendance/ping')).counted).toBe(false);
    const back = await ok('staff', 'POST', '/hr/attendance/break/end', {});
    expect(back).toMatchObject({ state: 'on_shift', workMode: 'hybrid', currentBreak: null, tasks: { doneToday: 1 } });
    expect((await ok('staff', 'POST', '/hr/attendance/ping')).counted).toBe(true);
    expect((await call('staff', 'POST', '/hr/attendance/away', { kind: 'lunch' })).status).toBe(409);
    expect(back.breaks.map((x: any) => x.kind)).toEqual(['away', 'lunch']);
    await ok('staff', 'POST', '/hr/attendance/clock-out');
    const seen = (await ok('owner', 'GET', '/hr/attendance')).find((x: any) => x.user_id === uid('staff'));
    expect(seen.breaks).toHaveLength(2);
    await ok('owner', 'PATCH', `/hr/employees/${empId('sales')}`, { workMode: 'remote' });
    expect((await ok('sales', 'GET', '/hr/attendance/today')).geofence).toBeNull();
  });

  it('the till: a cashier opens a shift, sells, and closes it', async () => {
    const p = await ok('admin', 'POST', '/products', { name: 'Gift box', unitPrice: 100, unit: 'box' });
    await ok('cashier', 'POST', '/commerce/pos/shift/open', { openingCash: 500 });
    const o = await ok('cashier', 'POST', '/commerce/orders', { channel: 'pos', items: [{ productId: p.id, description: 'Gift box', quantity: 2, unitPrice: 100 }] });
    await ok('cashier', 'POST', `/commerce/orders/${o.id}/checkout`, { mode: 'paid_now', paymentMethod: 'cash' });
    const shift = await ok('cashier', 'POST', '/commerce/pos/shift/close', { countedCash: 700 });
    expect(Number(shift.expectedCash)).toBe(700);
  });
});

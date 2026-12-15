/**
 * WAVE-2 (stack-backed) — the core security value of the whole e2e suite:
 * Postgres RLS + BusinessScopeGuard genuinely isolate tenants, and @Roles() is
 * enforced. SKIPPED until `E2E_STACK=1` (see test/support/stack.ts).
 *
 * Preconditions (Wave-2): local Supabase up + migrated; seed.sql loaded; the
 * test JWKS server running so SupabaseAuthGuard verifies minted tokens whose
 * `sub` matches the seeded users.
 */
import type { Server } from 'node:http';
import { describeStack } from '../support/stack';
import { bootRealApp, BootedRealApp } from '../bootstrap/test-app';
import { startJwksServer, stopJwksServer, bearer } from '../auth/test-auth';
import { loadSeed, clearSeed } from '../seed/seed-loader';
import { USER_A, USER_B, BIZ_1, BIZ_2 } from '../seed/identities';

describeStack('tenant isolation + role enforcement (RLS)', () => {
  let app: BootedRealApp;
  let jwks: Server | undefined;

  beforeAll(async () => {
    jwks = await startJwksServer();
    loadSeed();
    app = await bootRealApp();
  });

  afterAll(async () => {
    await app?.close();
    await stopJwksServer(jwks);
    try {
      clearSeed();
    } catch {
      /* best-effort */
    }
  });

  const get = (path: string, token: string, businessId?: string) =>
    fetch(`${app.api}${path}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        ...(businessId ? { 'x-business-id': businessId } : {}),
      },
    });

  it('owner A can read their own business', async () => {
    const token = (await bearer({ sub: USER_A.id, email: USER_A.email })).slice(7);
    const res = await get('/customers', token, BIZ_1.id);
    expect(res.status).toBe(200);
  });

  it('A is 403 on business 2 (not a member) — RLS + guard isolate tenants', async () => {
    const token = (await bearer({ sub: USER_A.id })).slice(7);
    const res = await get('/customers', token, BIZ_2.id);
    expect(res.status).toBe(403);
  });

  it('missing x-business-id → 400', async () => {
    const token = (await bearer({ sub: USER_A.id })).slice(7);
    const res = await get('/customers', token);
    expect(res.status).toBe(400);
  });

  it('viewer B can READ business 1 but cannot WRITE (role enforcement)', async () => {
    const token = (await bearer({ sub: USER_B.id, email: USER_B.email })).slice(7);

    const read = await get('/customers', token, BIZ_1.id);
    expect(read.status).toBe(200);

    const write = await fetch(`${app.api}/customers`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'x-business-id': BIZ_1.id,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Should Be Rejected', code: 'NOPE-1' }),
    });
    expect(write.status).toBe(403);
  });

  it('work feeds and lists are closed to non-members (Phase A)', async () => {
    const token = (await bearer({ sub: USER_A.id })).slice(7);
    for (const path of ['/work/tasks', '/work/projects', '/work/overview', '/work/workload',
      '/work/calendar?from=2026-12-01&to=2026-12-31', '/work/timeline?from=2026-12-01&to=2026-12-31']) {
      expect((await get(path, token, BIZ_2.id)).status).toBe(403);
    }
  });

  it('viewer B can read work but cannot plan projects or run the import', async () => {
    const token = (await bearer({ sub: USER_B.id, email: USER_B.email })).slice(7);
    expect((await get('/work/overview', token, BIZ_1.id)).status).toBe(200);
    for (const [path, body] of [['/work/projects', { name: 'Nope' }], ['/work/import', {}]] as const) {
      const res = await fetch(`${app.api}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'x-business-id': BIZ_1.id, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
    }
  });

  it('inbox stats and assignment rules: closed to non-members; viewers cannot change rules (Phase B1)', async () => {
    const a = (await bearer({ sub: USER_A.id })).slice(7);
    for (const path of ['/social/inbox/stats', '/social/assignment-rules']) {
      expect((await get(path, a, BIZ_2.id)).status).toBe(403);
    }
    const viewer = (await bearer({ sub: USER_B.id, email: USER_B.email })).slice(7);
    const res = await fetch(`${app.api}/social/assignment-rules`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${viewer}`, 'x-business-id': BIZ_1.id, 'Content-Type': 'application/json' },
      body: JSON.stringify({ memberIds: [USER_B.id] }),
    });
    expect(res.status).toBe(403);
  });

  it('WhatsApp Embedded Signup is owner/admin only and closed to other businesses (Phase B2)', async () => {
    const body = JSON.stringify({ code: 'x'.repeat(20), wabaId: '5550001', phoneNumberId: '7770001' });
    const post = async (token: string, businessId: string) => fetch(`${app.api}/social/whatsapp/embedded-signup`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'x-business-id': businessId, 'Content-Type': 'application/json' }, body,
    });
    expect((await post((await bearer({ sub: USER_B.id, email: USER_B.email })).slice(7), BIZ_1.id)).status).toBe(403);
    expect((await post((await bearer({ sub: USER_A.id })).slice(7), BIZ_2.id)).status).toBe(403);
  });

  it('lead attribution: closed to other businesses and to viewers; bad group → 400 (Phase B3)', async () => {
    const a = (await bearer({ sub: USER_A.id })).slice(7);
    expect((await get('/social/ads/attribution', a, BIZ_2.id)).status).toBe(403);
    const viewer = (await bearer({ sub: USER_B.id, email: USER_B.email })).slice(7);
    expect((await get('/social/ads/attribution', viewer, BIZ_1.id)).status).toBe(403);
    expect((await get('/social/ads/attribution?group=country', a, BIZ_1.id)).status).toBe(400);
  });

  it('deal → project is owner/admin only and closed to other businesses; bad score sort → 400 (Phase B4)', async () => {
    const dealId = '00000000-0000-4000-8000-000000000b40';
    const post = async (token: string, businessId: string) => fetch(`${app.api}/crm/deals/${dealId}/project`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'x-business-id': businessId, 'Content-Type': 'application/json' }, body: '{}',
    });
    expect((await post((await bearer({ sub: USER_B.id, email: USER_B.email })).slice(7), BIZ_1.id)).status).toBe(403);
    expect((await post((await bearer({ sub: USER_A.id })).slice(7), BIZ_2.id)).status).toBe(403);
    const a = (await bearer({ sub: USER_A.id })).slice(7);
    expect((await get('/customers?sort=score&band=boiling', a, BIZ_1.id)).status).toBe(400);
  });

  it('recurring invoices: closed to other businesses; viewers read only (Phase C1)', async () => {
    const a = (await bearer({ sub: USER_A.id })).slice(7);
    expect((await get('/recurring-invoices', a, BIZ_2.id)).status).toBe(403);
    const viewer = (await bearer({ sub: USER_B.id, email: USER_B.email })).slice(7);
    const res = await fetch(`${app.api}/recurring-invoices`, {
      method: 'POST', headers: { Authorization: `Bearer ${viewer}`, 'x-business-id': BIZ_1.id, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerId: USER_B.id, name: 'x', frequency: 'monthly', startDate: '2099-01-01', items: [{ description: 'x', quantity: 1, unitPrice: 1 }] }),
    });
    expect(res.status).toBe(403);
  });

  it('payment reminders: closed to other businesses; viewers cannot change settings (Phase C2)', async () => {
    const a = (await bearer({ sub: USER_A.id })).slice(7);
    for (const path of ['/invoice-reminders', '/invoice-reminders/settings']) expect((await get(path, a, BIZ_2.id)).status).toBe(403);
    const viewer = (await bearer({ sub: USER_B.id, email: USER_B.email })).slice(7);
    const res = await fetch(`${app.api}/invoice-reminders/settings`, {
      method: 'PUT', headers: { Authorization: `Bearer ${viewer}`, 'x-business-id': BIZ_1.id, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(res.status).toBe(403);
  });

  it('expense budgets: closed to other businesses; viewers cannot add budgets (Phase C3)', async () => {
    const a = (await bearer({ sub: USER_A.id })).slice(7);
    expect((await get('/expense-budgets', a, BIZ_2.id)).status).toBe(403);
    const viewer = (await bearer({ sub: USER_B.id, email: USER_B.email })).slice(7);
    const res = await fetch(`${app.api}/expense-budgets`, {
      method: 'POST', headers: { Authorization: `Bearer ${viewer}`, 'x-business-id': BIZ_1.id, 'Content-Type': 'application/json' },
      body: JSON.stringify({ category: 'Fuel', amount: 100 }),
    });
    expect(res.status).toBe(403);
  });

  it('an invalid business-id shape → 400 (never a DB hit)', async () => {
    const token = (await bearer({ sub: USER_A.id })).slice(7);
    const res = await get('/customers', token, 'not-a-uuid');
    expect(res.status).toBe(400);
  });
});

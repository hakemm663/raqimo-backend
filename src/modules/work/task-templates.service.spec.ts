import { ServiceUnavailableException } from '@nestjs/common';
import { cleanItems, TaskTemplatesService, toItems } from './task-templates.service';
import { DEFAULT_TEMPLATES, defaultTemplatesFor } from './task-templates.defaults';
import { BUSINESS_TYPES } from '../workspace/workspace.presets';
import { fakeDb, eqOf } from '../lifecycle/testing/fake-db';

const B = '0b000000-0000-0000-0000-00000000000b';
const MISSING = { code: 'PGRST205', message: "Could not find the table 'public.task_templates' in the schema cache" };

describe('template items', () => {
  it('maps camelCase DTO items to the stored snake_case shape', () => {
    expect(toItems([{ title: ' Kick-off ', role: 'sales', jobTitle: ' Sales ', condition: 'wants_social_setup', dueDays: 2, estimateMinutes: 30 }])).toEqual([
      { title: 'Kick-off', role: 'sales', job_title: 'Sales', condition: 'wants_social_setup', due_days: 2, priority: 'medium', description: null, estimate_minutes: 30 },
    ]);
  });
  it('cleans untrusted jsonb: drops empty titles, clamps days, rejects odd priorities', () => {
    expect(cleanItems([{ title: '' }, { title: 'A', due_days: 999, priority: 'asap', role: 5, condition: 'DROP TABLE' }, null])).toEqual([
      { title: 'A', role: null, job_title: null, condition: null, due_days: 0, priority: 'medium', description: null, estimate_minutes: null },
    ]);
  });
  it('treats a free-text role in stored JSON as a job-title hint (the DB only accepts member roles)', () => {
    expect(cleanItems([{ title: 'Logo', role: 'Designer', dueDays: 3 }])[0]).toMatchObject({ role: null, job_title: 'Designer', due_days: 3 });
    expect(cleanItems([{ title: 'Call', role: 'SALES', job_title: 'Account manager', due_days: 0 }])[0]).toMatchObject({ role: 'sales', job_title: 'Account manager' });
    expect(cleanItems('nope')).toEqual([]);
  });
});

describe('default templates', () => {
  it('every business type has at least one non-empty checklist with valid items', () => {
    for (const t of BUSINESS_TYPES) {
      const list = DEFAULT_TEMPLATES[t];
      expect(list.length).toBeGreaterThan(0);
      for (const tpl of list) {
        expect(cleanItems(tpl.items)).toHaveLength(tpl.items.length);
        expect(['deal_won', 'invoice_paid']).toContain(tpl.trigger);
        // A4's DB guard: role must be a member role (or null), title <= 200, job_title <= 80.
        for (const it of tpl.items) {
          expect([null, undefined, 'owner', 'admin', 'accountant', 'viewer', 'sales', 'courier', 'staff', 'cashier']).toContain(it.role);
          expect(it.title.length).toBeLessThanOrEqual(200);
          expect((it.job_title ?? '').length).toBeLessThanOrEqual(80);
        }
      }
    }
    expect(defaultTemplatesFor('unknown')).toBe(DEFAULT_TEMPLATES.other);
  });
});

describe('TaskTemplatesService', () => {
  const audit = () => ({ record: jest.fn() });

  it('seeds only the defaults whose names are missing (idempotent)', async () => {
    const { client, log } = fakeDb((op) => {
      if (op.table === 'businesses') return { data: { business_type: 'agency' } };
      if (op.action === 'insert') return { data: op.payload.map((r: any, i: number) => ({ id: `t${i}`, ...r })) };
      return { data: [{ name: 'new client ONBOARDING' }] };
    });
    const svc = new TaskTemplatesService({ forUser: () => client } as any, audit() as any);
    const r = await svc.seedDefaults('jwt', 'u1', B);
    expect(r).toMatchObject({ businessType: 'agency', created: 0 });
    expect(log.some((o) => o.action === 'insert')).toBe(false);
  });

  it('seeds the business type defaults on a fresh business', async () => {
    const { client, log } = fakeDb((op) => {
      if (op.table === 'businesses') return { data: { business_type: 'agency' } };
      if (op.action === 'insert') return { data: op.payload.map((r: any, i: number) => ({ id: `t${i}`, ...r })) };
      return { data: [] };
    });
    const a = audit();
    const svc = new TaskTemplatesService({ forUser: () => client } as any, a as any);
    const r = await svc.seedDefaults('jwt', 'u1', B);
    expect(r.created).toBe(DEFAULT_TEMPLATES.agency.length);
    const ins = log.find((o) => o.action === 'insert')!;
    expect(ins.payload[0]).toMatchObject({ business_id: B, trigger: 'deal_won', business_type: 'agency', active: true });
    expect(a.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'task_template.seed_defaults' }));
  });

  it('creates through the caller JWT, scoped to the business, and audits', async () => {
    const { client, log } = fakeDb((op) => ({ data: { id: 'x', name: op.payload?.name, trigger: op.payload?.trigger } }));
    const a = audit();
    const svc = new TaskTemplatesService({ forUser: () => client } as any, a as any);
    await svc.create('jwt', 'u1', B, { name: ' Onboarding ', items: [{ title: 'Call', dueDays: 0 }] });
    expect(log[0].payload).toMatchObject({ business_id: B, name: 'Onboarding', trigger: 'deal_won', active: true });
    expect(a.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'task_template.create', businessId: B }));
  });

  it('says "not available yet" (503) instead of a raw error before the migration lands', async () => {
    const { client } = fakeDb(() => ({ error: MISSING }));
    const svc = new TaskTemplatesService({ forUser: () => client } as any, audit() as any);
    await expect(svc.list('jwt', B)).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(svc.activeFor(client, B, ['deal_won'])).resolves.toBeNull();
  });

  it('activeFor filters active templates by trigger and business, and cleans items', async () => {
    const { client, log } = fakeDb(() => ({ data: [{ id: 't', items: [{ title: 'A', due_days: 1 }, { nope: true }] }] }));
    const svc = new TaskTemplatesService({} as any, audit() as any);
    const r = await svc.activeFor(client, B, ['deal_won', 'invoice_paid']);
    expect(r![0].items).toHaveLength(1);
    expect(eqOf(log[0], 'business_id')).toBe(B);
    expect(eqOf(log[0], 'active')).toBe(true);
    expect(log[0].filters).toContainEqual(['in', ['trigger', ['deal_won', 'invoice_paid']]]);
  });
});

describe('TaskTemplatesService.seedDefaults — Raqimo seller preset (Q8)', () => {
  function world(profile: any) {
    return fakeDb((op) => {
      if (op.table === 'businesses') return { data: { business_type: 'agency' } };
      if (op.table === 'business_profiles') return { data: profile };
      if (op.action === 'insert') return { data: op.payload.map((r: any, i: number) => ({ id: `t${i}`, ...r })) };
      return { data: [] };
    });
  }
  it('seeds A1\'s 9-step "Raqimo onboarding" when the website is raqmio.com', async () => {
    const { client, log } = world({ website_url: 'https://app.raqmio.com/en', sales_playbook: {} });
    const svc = new TaskTemplatesService({ forUser: () => client } as any, { record: jest.fn() } as any);
    const r = await svc.seedDefaults('jwt', 'u1', B);
    expect(r).toMatchObject({ preset: 'raqimo_seller', created: 1 });
    const row = log.find((o) => o.action === 'insert')!.payload[0];
    expect(row).toMatchObject({ name: 'Raqimo onboarding', trigger: 'deal_won' });
    expect(row.items).toHaveLength(9);
    expect(row.items.filter((x: any) => x.condition === 'wants_social_setup')).toHaveLength(2);
    expect(row.items.map((x: any) => x.job_title ?? null)).toEqual([null, 'Onboarding', 'Sales', 'Onboarding', 'Onboarding', 'Support', 'Creative', 'Support', 'Sales']);
    expect(cleanItems(row.items)).toHaveLength(9); // passes the same rules as A4's DB guard
  });
  it('also via playbook.preset = raqimo_saas; any other agency gets the generic default', async () => {
    const a = world({ website_url: null, sales_playbook: { preset: 'raqimo_saas' } });
    expect((await new TaskTemplatesService({ forUser: () => a.client } as any, { record: jest.fn() } as any).seedDefaults('jwt', 'u1', B)).preset).toBe('raqimo_seller');
    const b = world({ website_url: 'https://nilefoods.example', sales_playbook: {} });
    const r = await new TaskTemplatesService({ forUser: () => b.client } as any, { record: jest.fn() } as any).seedDefaults('jwt', 'u1', B);
    expect(r.preset).toBe('agency');
    expect(b.log.find((o) => o.action === 'insert')!.payload[0].name).toBe('New client onboarding');
  });
});

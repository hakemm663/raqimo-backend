import { NotFoundException } from '@nestjs/common';
import { matchesRole, SmartAssignService } from './smart-assign.service';
import { fakeDb, eqOf, Op } from '../lifecycle/testing/fake-db';
import { businessToday, addDays } from '../../common/time/business-date';

const B = '0b000000-0000-0000-0000-00000000000b';
const OWNER = 'owner-1';
const today = businessToday();

function world(o: { members?: any[]; employees?: any[]; tasks?: any[]; leave?: string[] } = {}) {
  return fakeDb((op: Op) => {
    switch (op.table) {
      case 'business_members': return { data: o.members ?? [] };
      case 'employees': return { data: o.employees ?? [] };
      case 'tasks':
        if (op.action === 'update') return { data: { id: 't1', assignee_user_id: op.payload.assignee_user_id } };
        if (op.filters.some(([f]) => f === 'maybeSingle')) return { data: { id: 't1', title: 'Logo', assignee_user_id: null } };
        return { data: o.tasks ?? [] };
      case 'leave_requests': return { data: (o.leave ?? []).map((user_id) => ({ user_id })) };
      case 'businesses': return { data: { owner_id: OWNER } };
      default: return { data: [] };
    }
  });
}
const m = (user_id: string, role: string, display_name: string, job_title: string | null = null) => ({ user_id, role, display_name, job_title });
const open = (assignee_user_id: string, due_date: string | null = null) => ({ assignee_user_id, due_date });

describe('matchesRole', () => {
  const s = (role: string, jobTitle: string | null = null, department: string | null = null) => ({ role, jobTitle, department });
  it('matches member roles by name; cashier counts as staff', () => {
    expect(matchesRole('sales', s('sales'))).toBe(true);
    expect(matchesRole('staff', s('cashier'))).toBe(true);
    expect(matchesRole('admin', s('staff'))).toBe(false);
  });
  it('matches job titles and departments case-insensitively', () => {
    expect(matchesRole('designer', s('staff', 'Senior Designer'))).toBe(true);
    expect(matchesRole('Social Media', s('staff', null, 'social media'))).toBe(true);
    expect(matchesRole('designer', s('staff', 'Developer'))).toBe(false);
  });
  it('"any" means any working member — never the owner or a read-only viewer', () => {
    expect(matchesRole('any', s('staff'))).toBe(true);
    expect(matchesRole('', s('owner'))).toBe(false);
    expect(matchesRole('any', s('viewer'))).toBe(false);
  });
});

describe('SmartAssignService.suggest', () => {
  const svc = new SmartAssignService({} as any, { record: jest.fn() } as any);

  it('picks the matching member with the lightest load (overdue counts double)', async () => {
    const { client, log } = world({
      members: [m(OWNER, 'owner', 'Owner'), m('a', 'staff', 'Aya'), m('b', 'staff', 'Badr')],
      tasks: [open('a'), open('a'), open('b', addDays(today, -2))], // Aya 2 open = 2; Badr 1 open + 1 overdue = 3
    });
    const r = await svc.suggest(client, B, 'staff');
    expect(r.pick).toBe('a');
    expect(r.fallback).toBe(false);
    expect(r.candidates.map((c) => [c.userId, c.score])).toEqual([['a', 2], ['b', 3]]);
    for (const op of log.filter((o) => o.table !== 'businesses')) expect(eqOf(op, 'business_id')).toBe(B);
  });

  it('skips people on approved leave today and archived employees', async () => {
    const { client } = world({
      members: [m('a', 'sales', 'Aya'), m('b', 'sales', 'Badr'), m('c', 'sales', 'Cyra')],
      employees: [{ user_id: 'c', status: 'archived' }],
      leave: ['a'],
    });
    const r = await svc.suggest(client, B, 'sales');
    expect(r.pick).toBe('b');
    expect(r.candidates.find((c) => c.userId === 'a')!.onLeave).toBe(true);
    expect(r.candidates.some((c) => c.userId === 'c')).toBe(false);
  });

  it('falls back to the owner (flagged) when nobody has the role', async () => {
    const { client } = world({ members: [m(OWNER, 'owner', 'Owner'), m('a', 'staff', 'Aya')] });
    const r = await svc.suggest(client, B, 'accountant');
    expect(r).toMatchObject({ pick: OWNER, fallback: true });
    expect(r.reason).toMatch(/Nobody on the team/);
  });

  it('spreads a batch using extraLoad', async () => {
    const { client } = world({ members: [m('a', 'staff', 'Aya'), m('b', 'staff', 'Badr')] });
    const extraLoad = new Map<string, number>([['a', 1]]);
    expect((await svc.suggest(client, B, 'staff', { extraLoad })).pick).toBe('b');
  });
});

describe('SmartAssignService.assignTask', () => {
  it('assigns under the caller JWT and audits the decision', async () => {
    const { client, log } = world({ members: [m('a', 'staff', 'Aya')] });
    const audit = { record: jest.fn() };
    const svc = new SmartAssignService({ forUser: () => client } as any, audit as any);
    const r = await svc.assignTask('jwt', 'u1', B, 't1', 'staff');
    expect(r.assigneeUserId).toBe('a');
    const upd = log.find((o) => o.table === 'tasks' && o.action === 'update')!;
    expect(upd.payload).toEqual({ assignee_user_id: 'a' });
    expect(eqOf(upd, 'business_id')).toBe(B);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'task.assign_smart', entityId: 't1', userId: 'u1' }));
  });

  it('404s a task the caller cannot see', async () => {
    const { client } = fakeDb(() => ({ data: null }));
    const svc = new SmartAssignService({ forUser: () => client } as any, { record: jest.fn() } as any);
    await expect(svc.assignTask('jwt', 'u1', B, 't1', 'staff')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('SmartAssignService job-title tier (A1 order: job title → role → owner)', () => {
  const svc = new SmartAssignService({} as any, { record: jest.fn() } as any);
  const team = [m(OWNER, 'owner', 'Owner'), m('sara', 'sales', 'Sara', 'Sales'), m('omar', 'staff', 'Omar', 'Onboarding'), m('dina', 'staff', 'Dina', 'Creative')];

  it('prefers the job title, even when someone else with the role is less busy', async () => {
    const { client } = world({ members: team, tasks: [open('dina'), open('dina')] });
    expect((await svc.suggest(client, B, { role: 'staff', jobTitle: 'Creative' })).pick).toBe('dina');
  });
  it('falls back to the role when nobody has the title (or they are on leave)', async () => {
    const { client } = world({ members: team, leave: ['dina'] });
    const r = await svc.suggest(client, B, { role: 'staff', jobTitle: 'Creative' });
    expect(r.pick).toBe('omar');
    expect(r.fallback).toBe(false);
  });
  it('no role and no title → the owner, flagged', async () => {
    const { client } = world({ members: [m(OWNER, 'owner', 'Owner')] });
    expect(await svc.suggest(client, B, { role: null, jobTitle: null })).toMatchObject({ pick: OWNER, fallback: true });
  });
});

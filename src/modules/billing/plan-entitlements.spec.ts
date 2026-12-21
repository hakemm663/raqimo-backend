import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ForbiddenException } from '@nestjs/common';
import { ENTITLEMENTS, entitlementFor, lockedModules } from './plan-entitlements';
import { PLANS } from './billing.service';
import { InvoicesService } from '../invoices/invoices.service';
import { TeamService } from '../team/team.service';
import { CreateHrEmployeeDto } from '../hr/hr-people.dto';

/** F-05: /billing/access, /invoices/quota and the plan cards must never disagree. */
describe('plan entitlements — one source of truth', () => {
  it('legacy free and expired get the Free allowance, never "no modules / limit 0"', () => {
    for (const plan of ['free', 'expired', 'something-unknown', null]) {
      const e = entitlementFor(plan as any);
      expect(e.invoiceLimit).toBe(10);
      expect(e.modules).toEqual(expect.arrayContaining(['dashboard', 'invoices', 'expenses', 'customers']));
      expect(e.teamMembersLimit).toBe(1);
    }
  });

  it('the plan cards read the same numbers', () => {
    for (const id of ['trial', 'starter', 'pro', 'business'] as const) {
      expect(PLANS[id].invoiceLimit).toBe(ENTITLEMENTS[id].invoiceLimit);
      expect(PLANS[id].teamMembersLimit).toBe(ENTITLEMENTS[id].teamMembersLimit);
      expect(PLANS[id].modules).toEqual(ENTITLEMENTS[id].modules);
    }
    // Matches the database backstop in invoice_quota (free 10, starter 50, the rest unlimited).
    expect(ENTITLEMENTS.starter.invoiceLimit).toBe(50);
    expect(ENTITLEMENTS.pro.invoiceLimit).toBeNull();
  });

  it('CRM, HR attendance and POS are outside Free and Starter, inside Pro', () => {
    for (const plan of ['free', 'starter']) {
      expect(lockedModules(['invoices', 'crm', 'pos', 'attendance', 'settings', 'dashboard'], plan)).toEqual(['crm', 'pos', 'attendance']);
    }
    expect(lockedModules(['invoices', 'crm', 'pos', 'attendance'], 'pro')).toEqual([]);
    expect(lockedModules(['social', 'ai'], 'pro')).toEqual(['social', 'ai']);
  });
});

describe('InvoicesService.quota answers from the entitlements', () => {
  const svc = (raw: any) => new InvoicesService({ forUser: () => ({ rpc: async () => ({ data: raw, error: null }) }) } as any, {} as any, {} as any);
  it('free: 10 a month, remaining from the database count', async () => {
    expect(await svc({ plan: 'free', limit: 10, used: 2, remaining: 8 }).quota('t', 'b')).toMatchObject({ plan: 'free', limit: 10, remaining: 8 });
  });
  it('expired: the Free allowance (the database alone would say unlimited)', async () => {
    expect(await svc({ plan: 'expired', limit: null, used: 12, remaining: null }).quota('t', 'b')).toMatchObject({ plan: 'expired', limit: 10, remaining: 0 });
  });
  it('pro: unlimited', async () => {
    expect(await svc({ plan: 'pro', limit: null, used: 400, remaining: null }).quota('t', 'b')).toMatchObject({ limit: null, remaining: null });
  });
});

describe('TeamService.assertSeatAvailable', () => {
  const svc = (plan: string, members: number) => new TeamService({
    forUser: () => ({
      rpc: async () => ({ data: plan, error: null }),
      from: () => { const c: any = {}; for (const m of ['select', 'eq', 'neq']) c[m] = () => c; c.then = (r: any) => r({ count: members, error: null }); return c; },
    }),
  } as any, {} as any, {} as any, {} as any);
  it('blocks a new login past the plan limit with an upgrade / HR-only hint', async () => {
    await expect(svc('free', 1).assertSeatAvailable('t', 'b')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc('starter', 3).assertSeatAvailable('t', 'b')).rejects.toThrow(/add the person in HR without a login/);
  });
  it('allows it under the limit, and always on unlimited plans', async () => {
    await expect(svc('starter', 2).assertSeatAvailable('t', 'b')).resolves.toBeUndefined();
    await expect(svc('business', 500).assertSeatAvailable('t', 'b')).resolves.toBeUndefined();
  });
});

describe('CreateHrEmployeeDto.inviteToLogin (F-11)', () => {
  const errs = async (body: any) => (await validate(plainToInstance(CreateHrEmployeeDto, { email: 'a@b.co', fullName: 'Ali', accessRole: 'staff', ...body }))).map((e) => e.property);
  it('is optional and boolean', async () => {
    expect(await errs({})).toEqual([]);
    expect(await errs({ inviteToLogin: true })).toEqual([]);
    expect(await errs({ inviteToLogin: 'yes' })).toContain('inviteToLogin');
  });
});

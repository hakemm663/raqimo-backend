import { BadRequestException, ConflictException } from '@nestjs/common';
import { HrPeopleService, toEmployee } from './hr-people.service';

const B = 'b0000000-0000-0000-0000-000000000001';
const ACTOR = 'a0000000-0000-0000-0000-000000000001';

/** Chainable PostgREST stub whose terminal result is `result()`. */
function chain(result: () => any) {
  const c: any = {};
  for (const m of ['select', 'eq', 'neq', 'ilike', 'in', 'gte', 'order', 'range', 'insert', 'update', 'delete', 'upsert', 'is', 'or']) c[m] = jest.fn(() => c);
  c.maybeSingle = jest.fn(async () => result());
  c.single = jest.fn(async () => result());
  c.then = (res: any, rej: any) => Promise.resolve(result()).then(res, rej);
  return c;
}

function make(opts: { rows?: Record<string, () => any>; team?: any; admin?: any }) {
  const forUser = () => ({ from: (t: string) => chain(opts.rows?.[t] ?? (() => ({ data: null, error: null }))) });
  const supabase = { forUser, admin: () => opts.admin ?? { from: () => chain(() => ({ data: null, error: null })) } } as any;
  return new HrPeopleService(supabase, opts.team ?? {}, { send: jest.fn(async () => true) } as any, { get: () => undefined } as any, { record: jest.fn() } as any);
}

describe('toEmployee', () => {
  it('maps the record to camelCase with numeric balances and the shift', () => {
    const e = toEmployee({ id: 'e1', user_id: 'u1', employee_code: 'EMP-001', full_name: 'Ali', email: 'a@b.co', annual_leave_days: '19.0', sick_leave_days: '7',
      shift: { id: 's1', name: 'Office', start_time: '09:00:00', end_time: '17:00:00', work_days: [0, 1], grace_minutes: 10 }, status: 'active', access_role: 'staff' });
    expect(e).toMatchObject({ fullName: 'Ali', annualLeaveDays: 19, sickLeaveDays: 7, hasLogin: true, shift: { startTime: '09:00', endTime: '17:00' } });
  });
});

describe('HrPeopleService.createEmployee', () => {
  it('refuses a duplicate e-mail before creating any login', async () => {
    const team = { createEmployee: jest.fn() };
    const svc = make({ team, rows: { employees: () => ({ data: { id: 'e1', status: 'active' }, error: null }) } });
    await expect(svc.createEmployee('tok', ACTOR, B, { email: 'A@b.co', fullName: 'Ali', accessRole: 'staff' } as any)).rejects.toBeInstanceOf(ConflictException);
    expect(team.createEmployee).not.toHaveBeenCalled();
  });

  it('records staff without a login by default: no account, no e-mail', async () => {
    const team = { createEmployee: jest.fn() };
    let call = 0;
    const svc = make({ team, rows: { employees: () => (call++ === 0
      ? { data: null, error: null }
      : { data: { id: 'e7', user_id: null, employee_code: 'EMP-003', full_name: 'Omar', email: 'omar@b.co', annual_leave_days: 21, sick_leave_days: 7 }, error: null }) } });
    const res = await svc.createEmployee('tok', ACTOR, B, { email: 'Omar@b.co', fullName: 'Omar', accessRole: 'staff' } as any);
    expect(team.createEmployee).not.toHaveBeenCalled();
    expect(res.employee).toMatchObject({ id: 'e7', hasLogin: false });
    expect(res.account).toEqual({ invited: false, credentialsSent: false, accountCreated: false, message: null });
  });

  it('with inviteToLogin, creates the login, then the HR record linked to it', async () => {
    const team = { createEmployee: jest.fn(async () => ({ userId: 'u9', credentialsSent: true, accountCreated: true, message: 'ok' })) };
    let call = 0;
    const svc = make({ team, rows: { employees: () => (call++ === 0
      ? { data: null, error: null }
      : { data: { id: 'e9', user_id: 'u9', employee_code: 'EMP-002', full_name: 'Sara', email: 'sara@b.co', annual_leave_days: 21, sick_leave_days: 7 }, error: null }) } });
    const res = await svc.createEmployee('tok', ACTOR, B, { email: 'Sara@B.co', fullName: 'Sara', accessRole: 'sales', department: 'Sales', inviteToLogin: true } as any);
    expect(team.createEmployee).toHaveBeenCalledWith('tok', B, ACTOR, expect.objectContaining({ email: 'sara@b.co', role: 'sales', displayName: 'Sara' }));
    expect(res.employee).toMatchObject({ id: 'e9', employeeCode: 'EMP-002' });
    expect(res.account).toMatchObject({ invited: true, credentialsSent: true });
  });
});

describe('HrPeopleService.archiveEmployee', () => {
  it('will not archive the caller themselves', async () => {
    const svc = make({ rows: { employees: () => ({ data: { id: 'e1', user_id: ACTOR, status: 'active' }, error: null }) } });
    await expect(svc.archiveEmployee('tok', ACTOR, B, 'e1')).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('HrPeopleService payroll', () => {
  it('toEmployee includes salary fields', () => {
    const e = toEmployee({ id: 'e1', user_id: null, employee_code: 'EMP-001', full_name: 'Ali', email: 'a@b.co',
      annual_leave_days: 21, sick_leave_days: 7, base_salary: '8000.00', pay_cycle: 'monthly', bank_account: '123456' });
    expect(e.baseSalary).toBe(8000);
    expect(e.payCycle).toBe('monthly');
    expect(e.bankAccount).toBe('123456');
  });

  it('toEmployee handles null salary', () => {
    const e = toEmployee({ id: 'e2', user_id: null, employee_code: 'EMP-002', full_name: 'Sara', email: 's@b.co',
      annual_leave_days: 21, sick_leave_days: 7, base_salary: null, pay_cycle: null, bank_account: null });
    expect(e.baseSalary).toBeNull();
    expect(e.payCycle).toBeNull();
  });

  it('payrollSummary calls the RPC and maps rows', async () => {
    const rpcRow = { employee_id: 'e1', full_name: 'Ali', job_title: 'Dev', base_salary: '8000', gross: '8000', deductions: '500', net: '7500', paid_at: '2026-12-31', payslip_id: 'ps1' };
    const forUser = () => ({ rpc: jest.fn(async () => ({ data: [rpcRow], error: null })), from: () => chain(() => ({ data: null, error: null })), auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } });
    const svc = new HrPeopleService({ forUser } as any, {} as any, { send: jest.fn() } as any, { get: () => undefined } as any, { record: jest.fn() } as any);
    const result = await svc.payrollSummary('tok', B, '2026-12');
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ employeeId: 'e1', gross: 8000, net: 7500, paidAt: '2026-12-31' });
  });
});

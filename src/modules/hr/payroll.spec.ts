import { HrPeopleService, type PayrollLine } from './hr-people.service';
import { perMonth } from '../payments/recurring-expenses.service';

const line = (o: Partial<PayrollLine>): PayrollLine => ({ employeeId: 'e1', fullName: 'A', jobTitle: null, baseSalary: 9000, gross: null, deductions: null, net: null, paidAt: null, payslipId: null, ...o });

function setup(team: PayrollLine[]) {
  const saved: any[] = [];
  const q: any = { upsert: (rows: any[]) => { saved.push(...rows); return q; }, select: async () => ({ data: saved.map((r) => ({ id: 'p', net: r.gross - r.deductions })), error: null }) };
  const svc = Object.create(HrPeopleService.prototype) as HrPeopleService;
  Object.assign(svc, { supabase: { forUser: () => ({ from: () => q }) }, audit: { record: jest.fn() }, payrollSummary: async () => team });
  return { svc, saved };
}

describe('payMonth', () => {
  it('pays everyone with a salary once, and leaves paid people alone', async () => {
    const { svc, saved } = setup([line({}), line({ employeeId: 'e2', baseSalary: 7000 }), line({ employeeId: 'e3', paidAt: '2026-11-30' }), line({ employeeId: 'e4', baseSalary: null })]);
    await expect(svc.payMonth('t', 'u', 'b', { month: '2026-11', paidAt: '2026-11-30' })).resolves.toEqual({ month: '2026-11', people: 2, total: 16000 });
    expect(saved.map((r) => r.employee_id)).toEqual(['e1', 'e2']);
  });
  it('uses the amounts the owner typed, only for the people listed', async () => {
    const { svc, saved } = setup([line({}), line({ employeeId: 'e2' })]);
    await expect(svc.payMonth('t', 'u', 'b', { month: '2026-11', paidAt: '2026-11-30', lines: [{ employeeId: 'e2', gross: 9500, deductions: 300 }] })).resolves.toMatchObject({ people: 1, total: 9200 });
    expect(saved).toHaveLength(1);
  });
  it('says what is missing instead of saving nothing quietly', async () => {
    await expect(setup([line({ baseSalary: null })]).svc.payMonth('t', 'u', 'b', { month: '2026-11', paidAt: '2026-11-30' })).rejects.toThrow('Add salaries');
    await expect(setup([line({ paidAt: '2026-11-30' })]).svc.payMonth('t', 'u', 'b', { month: '2026-11', paidAt: '2026-11-30' })).rejects.toThrow('already paid');
    await expect(setup([line({})]).svc.payMonth('t', 'u', 'b', { month: '2026-11', paidAt: '2099-01-01' })).rejects.toThrow('future');
  });
});

describe('perMonth', () => {
  it('puts every frequency on the same scale', () => {
    expect([perMonth(1200, 'yearly'), perMonth(300, 'quarterly'), perMonth(25000, 'monthly'), perMonth(120, 'weekly')]).toEqual([100, 100, 25000, 520]);
  });
});

import { resolveTaskPerson } from './task-person';

const U = '11111111-1111-4111-8111-111111111111';
const MADE_UP = '99999999-9999-4999-8999-999999999999';
const db = (tables: { member?: any; employees?: any[] }) => ({
  from: (t: string) => {
    const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: tables.member ?? null }), limit: async () => ({ data: t === 'employees' ? tables.employees ?? [] : [] }) };
    return q;
  },
}) as any;
const staff = [
  { full_name: 'Tarek Salah', job_title: 'Warehouse supervisor', user_id: null, status: 'active' },
  { full_name: 'Mona Adel', job_title: 'Packer', user_id: U, status: 'active' },
  { full_name: 'Doaa Kamal', job_title: 'Packer', user_id: null, status: 'active' },
];

describe('resolveTaskPerson', () => {
  it('trusts an id only when it belongs to the team', async () => {
    expect(await resolveTaskPerson(db({ member: { display_name: 'Mona' } }), 'b', U, null)).toEqual({ userId: U, label: 'Mona' });
    expect(await resolveTaskPerson(db({}), 'b', MADE_UP, null)).toEqual({});
  });
  it('finds an employee without a login by job title, even next to a made-up id', async () => {
    expect(await resolveTaskPerson(db({ employees: staff }), 'b', MADE_UP, 'warehouse  Supervisor')).toEqual({ label: 'Tarek Salah', nameInTitle: 'Tarek Salah' });
  });
  it('assigns to the login when the named employee has one, and reads a name sent as an id', async () => {
    expect(await resolveTaskPerson(db({ employees: staff }), 'b', 'Mona Adel', undefined)).toEqual({ userId: U, label: 'Mona Adel' });
  });
  it('asks when two people fit or nobody does', async () => {
    expect((await resolveTaskPerson(db({ employees: staff }), 'b', null, 'packer')).problem?.[0]).toContain('Mona Adel, Doaa Kamal');
    expect((await resolveTaskPerson(db({ employees: staff }), 'b', null, 'pilot')).problem?.[0]).toContain('could not find');
  });
  it('ignores people who left', async () => {
    expect((await resolveTaskPerson(db({ employees: [{ ...staff[0], status: 'archived' }] }), 'b', null, 'Tarek')).problem).toBeTruthy();
  });
});

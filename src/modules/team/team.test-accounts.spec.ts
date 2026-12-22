import { isTestEmail, TeamService } from './team.service';

const B = '7031393b-e9f7-4512-9d3e-35ba4f8f9cd9';

function make() {
  const chain = (result: any) => {
    const q: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') return (res: any) => Promise.resolve(result).then(res);
        if (prop === 'single' || prop === 'maybeSingle') return () => Promise.resolve(result);
        return () => q;
      },
    });
    return q;
  };
  const createUser = jest.fn().mockResolvedValue({ data: { user: { id: 'new-user-1234' } }, error: null });
  const admin: any = {
    rpc: jest.fn().mockResolvedValue({ data: null, error: null }), // no existing account
    auth: { admin: { createUser } },
    from: (t: string) => chain(t === 'business_members'
      ? { data: { user_id: 'new-user-1234', role: 'staff', created_at: 'now', display_name: 'Omar', job_title: 'Onboarding' }, error: null }
      : { data: { name: 'Raqimo Teck' }, error: null }),
  };
  const user: any = {
    rpc: jest.fn().mockResolvedValue({ data: 'business', error: null }),
    from: () => chain({ data: null, count: 1, error: null }),
  };
  const email = { send: jest.fn().mockResolvedValue(true) };
  const audit = { record: jest.fn() };
  const svc = new TeamService({ admin: () => admin, forUser: () => user } as any, audit as any, { get: () => undefined } as any, email as any);
  return { svc, email, audit, createUser };
}

describe('test employees (@raqimo.test)', () => {
  it('isTestEmail matches only the reserved domain', () => {
    expect(isTestEmail('Omar.Onboarding@RAQIMO.test ')).toBe(true);
    expect(isTestEmail('omar@raqimo.test.evil.com')).toBe(false);
    expect(isTestEmail('omar@raqmio.com')).toBe(false);
  });

  it('creates the login but never sends the welcome e-mail (or returns the password)', async () => {
    const { svc, email, audit, createUser } = make();
    const r: any = await svc.createEmployee('t', B, 'owner-1', { email: 'omar.onboarding@raqimo.test', role: 'staff', displayName: 'Omar', jobTitle: 'Onboarding' });
    expect(createUser).toHaveBeenCalledWith(expect.objectContaining({ email: 'omar.onboarding@raqimo.test', email_confirm: true }));
    expect(email.send).not.toHaveBeenCalled();
    expect(r).toMatchObject({ testAccount: true, credentialsSent: false, accountCreated: true });
    expect(JSON.stringify(r)).not.toMatch(/password/i);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ testAccount: true, credentialsSent: false }) }));
  });

  it('a real address still gets the e-mail', async () => {
    const { svc, email } = make();
    const r: any = await svc.createEmployee('t', B, 'owner-1', { email: 'person@example.com', role: 'staff', displayName: 'P' });
    expect(email.send).toHaveBeenCalledTimes(1);
    expect(r.testAccount).toBeUndefined();
  });
});

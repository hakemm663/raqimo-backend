import { isReservedAddress } from '../../email/email.service';
import { PlanNoticeService } from './plan-notice.service';

/** Subscriptions, businesses and a working business_events table, enough for the claim. */
function setup(subs: object[] = []) {
  const events: { id: number; business_id: string; kind: string; period: string }[] = [];
  const from = (table: string) => {
    const f: Record<string, any> = {};
    let row: any = null;
    const answer = () => {
      if (table === 'subscriptions') return { data: subs, error: null };
      if (table === 'businesses') return { data: { name: 'Nile Farms', email: null, owner_id: 'owner-1' }, error: null };
      if (row) return { data: { id: row.id }, error: null };
      return { data: events.filter((e) => e.business_id === f.business_id && e.kind === f.kind && e.period === f['data->>period']).slice(0, 1), error: null };
    };
    const c: any = {
      eq: (k: string, v: unknown) => { f[k] = v; return c; },
      insert: (r: any) => { row = { id: events.length + 1, business_id: r.business_id, kind: r.kind, period: r.data.period }; events.push(row); return c; },
      maybeSingle: async () => answer(), single: async () => answer(),
      then: (ok: any) => Promise.resolve(answer()).then(ok),
    };
    for (const m of ['select', 'in', 'gte', 'order', 'limit']) c[m] = () => c;
    return c;
  };
  const admin = { from, auth: { admin: { getUserById: async () => ({ data: { user: { email: 'owner@nile.eg' } } }) } } };
  const email = { send: jest.fn().mockResolvedValue(true) };
  const bell = { sendToUser: jest.fn().mockResolvedValue(undefined) };
  return { svc: new PlanNoticeService({ admin: () => admin } as any, email as any, bell as any), email, bell };
}
const SUB = { business_id: 'b1', plan: 'business', current_period_start: '2026-12-23T08:31:00+00:00', current_period_end: '2027-12-23T08:31:00+00:00' };

describe('PlanNoticeService', () => {
  it('tells the owner about a plan switched on by hand, without claiming a payment', async () => {
    const { svc, email, bell } = setup([SUB]);
    await expect(svc.sweep()).resolves.toBe(1);
    expect(bell.sendToUser).toHaveBeenCalledWith('owner-1', expect.objectContaining({ titleEn: 'Business plan is active', bodyEn: 'Everything in Business is open until 2027-12-23.' }), expect.anything(), 'b1');
    const mail = email.send.mock.calls[0][0];
    expect(mail.to).toBe('owner@nile.eg');
    expect(mail.html).not.toMatch(/Payment received|Amount paid/);
  });

  it('says it once, however often the sweep runs', async () => {
    const { svc, email } = setup([SUB]);
    await svc.sweep();
    await expect(svc.sweep()).resolves.toBe(0);
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  it('the payment callback and the sweep share one marker, though they write the time differently', async () => {
    const { svc, email } = setup([SUB]);
    await svc.announce({ businessId: 'b1', plan: 'business', periodStart: '2026-12-23T08:31:00.000Z', periodEnd: SUB.current_period_end }, { amountEgp: 2999, reference: 'r1', card: null });
    await expect(svc.sweep()).resolves.toBe(0);
    expect(email.send).toHaveBeenCalledTimes(1);
    expect(email.send.mock.calls[0][0].html).toContain('Amount paid');
  });
});

describe('isReservedAddress', () => {
  it('stops mail to test domains only', () => {
    expect(['a@nilefoods.test', 'a@example.com', 'a@staff.example.com', 'a@x.invalid'].every(isReservedAddress)).toBe(true);
    expect(['info@intrac.co', 'a@gmail.com', 'a@contest.com', 'a@myexample.com'].some(isReservedAddress)).toBe(false);
  });
});

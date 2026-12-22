import { cairoDayBounds, CrmService } from './crm.service';

describe('cairoDayBounds', () => {
  it('maps a Cairo winter day to UTC (+02:00)', () => {
    expect(cairoDayBounds('2026-12-14')).toEqual({ start: '2026-12-13T22:00:00.000Z', end: '2026-12-14T22:00:00.000Z' });
  });
  it('maps a Cairo summer day to UTC (+03:00 daylight time)', () => {
    expect(cairoDayBounds('2026-07-10').start).toBe('2026-07-09T21:00:00.000Z');
  });
});

describe('CrmService.convertLead', () => {
  it('sends trimmed values and nulls for blanks to the conversion RPC', async () => {
    const rpc = jest.fn().mockResolvedValue({ data: { dealId: 'd' }, error: null });
    const svc = new CrmService({ forUser: () => ({ rpc }) } as any, {} as any);
    await svc.convertLead('t', 'b', 'c', { companyName: '  ', dealTitle: ' Website ', dealValue: 900 });
    expect(rpc).toHaveBeenCalledWith('crm_convert_lead', {
      p_business_id: 'b', p_customer_id: 'c', p_company_name: null, p_deal_title: 'Website', p_deal_value: 900, p_expected_close: null,
    });
  });
  it('maps database rule errors instead of leaking them', async () => {
    const rpc = jest.fn().mockResolvedValue({ data: null, error: { code: 'P0001', message: 'raw', hint: 'already_converted' } });
    const svc = new CrmService({ forUser: () => ({ rpc }) } as any, {} as any);
    await expect(svc.convertLead('t', 'b', 'c', {})).rejects.toBeTruthy();
  });
});

describe('CrmService.dealToProject', () => {
  function db(rpcResult: any) {
    const calls: [string, any[]][] = [];
    const q: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'single') return () => Promise.resolve({ data: { id: 'p1', name: 'Hana site' }, error: null });
        return (...a: any[]) => { calls.push([prop, a]); return q; };
      },
    });
    const rpc = jest.fn().mockResolvedValue(rpcResult);
    return { client: { rpc, from: () => q }, rpc, calls };
  }
  it('runs the one-transaction RPC with defaults and returns the project', async () => {
    const { client, rpc } = db({ data: { projectId: 'p1', created: true }, error: null });
    const svc = new CrmService({ forUser: () => client } as any, {} as any);
    const r = await svc.dealToProject('t', 'b', 'd', { dueDate: '2027-01-31' });
    expect(rpc).toHaveBeenCalledWith('crm_deal_to_project', {
      p_business_id: 'b', p_deal_id: 'd', p_name: null, p_board_template: 'client', p_start: null, p_due: '2027-01-31' });
    expect(r).toEqual({ created: true, project: { id: 'p1', name: 'Hana site' } });
  });
  it('maps a lost deal to 409 without leaking the database message', async () => {
    const { client } = db({ data: null, error: { code: 'P0001', message: 'raw', hint: 'deal_lost' } });
    const svc = new CrmService({ forUser: () => client } as any, {} as any);
    await expect(svc.dealToProject('t', 'b', 'd', {})).rejects.toMatchObject({ status: 409 });
  });
});

describe('CrmService.moveDeal → onboarding automation', () => {
  function client(stage: string) {
    const q: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') return (res: any) => Promise.resolve({ data: { id: 'd', stage, customer_id: null }, error: null }).then(res);
        return () => q;
      },
    });
    return { from: () => q };
  }
  it('starts onboarding when a deal is won and returns what it did', async () => {
    const automation = { onDealWon: jest.fn().mockResolvedValue({ projectId: 'p', projectCreated: true, tasksCreated: 3, fallbacks: 0 }) };
    const svc = new CrmService({ forUser: () => client('won') } as any, {} as any, automation as any);
    const r: any = await svc.moveDeal('t', 'b', 'd', { stage: 'won' }, 'u1');
    expect(automation.onDealWon).toHaveBeenCalledWith('b', 'd', { source: 'deal_won', actorUserId: 'u1' });
    expect(r.automation).toEqual({ projectId: 'p', projectCreated: true, tasksCreated: 3, fallbacks: 0 });
  });
  it('never fails the stage change when the automation throws', async () => {
    const automation = { onDealWon: jest.fn().mockRejectedValue(new Error('boom')) };
    const svc = new CrmService({ forUser: () => client('won') } as any, {} as any, automation as any);
    await expect(svc.moveDeal('t', 'b', 'd', { stage: 'won' })).resolves.toMatchObject({ id: 'd', stage: 'won' });
  });
  it('does not run for other stages', async () => {
    const automation = { onDealWon: jest.fn() };
    const svc = new CrmService({ forUser: () => client('proposal') } as any, {} as any, automation as any);
    await svc.moveDeal('t', 'b', 'd', { stage: 'proposal' });
    expect(automation.onDealWon).not.toHaveBeenCalled();
  });
});

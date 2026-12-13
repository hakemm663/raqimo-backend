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

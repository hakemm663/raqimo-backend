import { ROLE_CAN_WRITE, ROLE_MODULES } from './workspace.presets';

describe('Q9 role matrix (UI hints aligned with backend @Roles)', () => {
  it('sales sees the social inbox and reads invoices, but cannot write invoices', () => {
    expect(ROLE_MODULES.sales).toEqual(expect.arrayContaining(['social', 'invoices', 'crm', 'customers']));
    expect(ROLE_CAN_WRITE.sales).toContain('social');
    expect(ROLE_CAN_WRITE.sales).not.toContain('invoices');
  });
  it('staff still sees neither invoices nor the inbox', () => {
    expect(ROLE_MODULES.staff).not.toEqual(expect.arrayContaining(['invoices']));
    expect(ROLE_MODULES.staff).not.toContain('social');
  });
});

import { addDays, businessToday } from '../../common/time/business-date';
import { aiHarness, fakeDb } from './testing/ai-harness';

/**
 * What the owner is shown before Confirm, and what Confirm really does.
 * These pin behaviour, not structure: everything goes through aiHarness().
 */
const INVOICE = { id: 'inv-1', invoice_number: 'INV-7', total: 1000, amount_paid: 400, status: 'partial', currency: 'EGP' };

describe('proposals: what the owner sees before Confirm', () => {
  it('matches a known customer and keeps the price the owner gave', async () => {
    const ai = aiHarness({ db: fakeDb({ customers: [{ data: [{ id: 'c1', name: 'Nile Imports' }] }] }) });
    const p = await ai.prepare('create_invoice', { customer_name: 'nile imports', items: [{ description: 'Mango 4 kg', quantity: 3, unit_price: 400 }] });
    expect(p.problems).toEqual([]);
    expect(p.arguments).toMatchObject({ customer_id: 'c1', new_customer: false, currency: 'EGP' });
    expect(p.summary).toBe('Invoice for Nile Imports: 3 × Mango 4 kg @ 400');
  });

  it('marks an unknown customer as new instead of guessing one', async () => {
    const p = await aiHarness({ db: fakeDb({ customers: [{ data: [] }] }) }).prepare('create_invoice', { customer_name: 'New Co', items: [{ description: 'x', unit_price: 1 }] });
    expect(p.arguments).toMatchObject({ customer_id: null, new_customer: true });
  });

  it('stops on a missing price, a past due date and a name two customers share', async () => {
    const ai = aiHarness({ db: fakeDb({ customers: [{ data: [{ id: 'a', name: 'Ali' }, { id: 'b', name: 'Ali' }] }] }) });
    const p = await ai.prepare('create_invoice', { customer_name: 'Ali', items: [{ description: 'Onion' }], due_date: '2020-01-01' });
    expect(p.problems).toEqual(['A price is missing.', 'More than one customer is called "Ali".', 'The due date is in the past.']);
  });

  it('never bills 0 by guess: uses the one saved price, or stops', async () => {
    const ask = (products: object[]) => aiHarness({ db: fakeDb({ customers: [{ data: [] }], products: products.map((data) => ({ data })) as any }) })
      .prepare('create_invoice', { customer_name: 'New Co', items: [{ description: 'Orange 15 kg', quantity: 50, unit_price: 0 }] });
    const one = await ask([[{ unit_price: '360' }]]);
    expect([one.problems, one.summary]).toEqual([[], 'Invoice for New Co (new customer): 50 × Orange 15 kg @ 360']);
    expect((await ask([[{ unit_price: 200 }, { unit_price: 360 }]])).problems).toEqual(['A price is missing.']);
    expect((await ask([[], []])).problems).toEqual(['A price is missing.']);
  });

  it('answers in Arabic when the question was in Arabic', async () => {
    const p = await aiHarness({ db: fakeDb({}) }).prepare('record_expense', {}, true);
    expect(p.problems).toEqual(['المبلغ غير محدد.']);
  });

  it('dates an expense today unless told otherwise, and refuses the future', async () => {
    const ai = aiHarness({ db: fakeDb({}) });
    expect((await ai.prepare('record_expense', { amount: '250', category: 'Rent' })).arguments).toMatchObject({ amount: 250, category: 'Rent', spent_at: businessToday() });
    expect((await ai.prepare('record_expense', { amount: 5, spent_at: addDays(businessToday(), 2) })).problems).toEqual(['The date is in the future.']);
  });

  it('refuses a payment above what is still owed', async () => {
    const ai = aiHarness({ db: fakeDb({ invoices: [{ data: INVOICE }] }) });
    expect((await ai.prepare('record_payment', { invoice_number: 'inv-7', amount: 601 })).problems).toEqual(['That is more than the 600.00 EGP still owed.']);
    expect((await ai.prepare('record_payment', { invoice_number: 'inv-7', amount: 600, method: 'wallet' })).arguments).toMatchObject({ invoice_id: 'inv-1', method: 'mobile_wallet' });
  });

  it('will not void an invoice that has payments, nor edit a paid one', async () => {
    expect((await aiHarness({ db: fakeDb({ invoices: [{ data: INVOICE }] }) }).prepare('void_invoice', { invoice_number: 'INV-7' })).problems).toHaveLength(1);
    expect((await aiHarness({ db: fakeDb({ invoices: [{ data: { ...INVOICE, status: 'paid' } }] }) }).prepare('edit_invoice', { invoice_number: 'INV-7', discount: 5 })).problems)
      .toEqual(['Invoice INV-7 is fully paid and cannot be edited.']);
  });

  it('warns about a duplicate customer and an unknown invoice', async () => {
    expect((await aiHarness({ db: fakeDb({ customers: [{ data: [{ id: 'x' }] }] }) }).prepare('create_customer', { name: 'Ali' })).problems).toEqual(['A customer named "Ali" already exists.']);
    expect((await aiHarness({ db: fakeDb({}) }).prepare('send_payment_reminder', { invoice_number: 'INV-9' })).problems).toEqual(['Invoice INV-9 was not found.']);
  });
});

describe('confirm: runs the stored proposal once, through the normal services', () => {
  const pending = (tool: string, args: object, role = 'owner') => fakeDb({
    ai_tool_calls: [{ data: { id: 'call-1', tool_name: tool, arguments: args } }, { data: null }],
    business_members: [{ data: { role } }],
    customers: [{ data: { id: 'c-new' } }],
  });
  const statuses = (db: ReturnType<typeof fakeDb>) => db.calls.filter((c) => c.table === 'ai_tool_calls' && c.op === 'update').map((c) => (c.args[0] as any).status);

  it('records an expense, marks the call executed and audits it', async () => {
    const db = pending('record_expense', { amount: 900, category: 'Rent', spent_at: '2026-12-01' });
    const payments = { createExpense: jest.fn().mockResolvedValue({ id: 'e1' }) };
    const ai = aiHarness({ db, payments });
    await expect(ai.confirm()).resolves.toMatchObject({ executed: true, result: { id: 'e1' } });
    expect(payments.createExpense).toHaveBeenCalledWith('jwt', 'user-1', 'biz-1', { amount: 900, category: 'Rent', description: undefined, spentAt: '2026-12-01' });
    expect(statuses(db)).toEqual(['executing', 'executed']);
    expect(ai.audit.record).toHaveBeenCalledTimes(1);
  });

  it('creates the new customer first, then the invoice', async () => {
    const invoices = { create: jest.fn().mockResolvedValue({ id: 'i1', invoice_number: 'INV-1', status: 'sent', total: 1200, currency: 'EGP' }) };
    const ai = aiHarness({ db: pending('create_invoice', { new_customer: true, customer_name: 'New Co', items: [{ description: 'Mango', quantity: 3, unit_price: 400 }] }), invoices });
    await expect(ai.confirm()).resolves.toMatchObject({ result: { invoice_number: 'INV-1', total: 1200 } });
    expect(invoices.create).toHaveBeenCalledWith('jwt', 'user-1', 'biz-1', expect.objectContaining({ customerId: 'c-new', items: [{ description: 'Mango', quantity: 3, unitPrice: 400 }] }));
  });

  it('marks the call failed and passes the error on', async () => {
    const db = pending('record_payment', { invoice_id: 'inv-1', amount: 5, method: 'cash' });
    const ai = aiHarness({ db, payments: { payInvoice: jest.fn().mockRejectedValue(new Error('too much')) } });
    await expect(ai.confirm()).rejects.toThrow('too much');
    expect(statuses(db)).toEqual(['executing', 'failed']);
  });

  it('refuses an agent action the role may not run', async () => {
    const actions = { isAgentAction: () => true, execute: jest.fn() };
    await expect(aiHarness({ db: pending('decide_leave', {}, 'sales'), actions }).confirm()).rejects.toThrow('Your role cannot run this action.');
    expect(actions.execute).not.toHaveBeenCalled();
  });

  it('re-checks the role for money actions too: it may have changed since the proposal', async () => {
    const payments = { createExpense: jest.fn() };
    await expect(aiHarness({ db: pending('record_expense', { amount: 5 }, 'viewer'), payments }).confirm()).rejects.toThrow('Your role cannot run this action.');
    expect(payments.createExpense).not.toHaveBeenCalled();
  });

  it('a second tap finds nothing to run; an old proposal says it expired', async () => {
    await expect(aiHarness({ db: fakeDb({ ai_tool_calls: [{ data: null }, { data: { status: 'executed' } }] }) }).confirm()).rejects.toThrow('already handled');
    await expect(aiHarness({ db: fakeDb({ ai_tool_calls: [{ data: null }, { data: { status: 'pending' } }] }) }).confirm()).rejects.toThrow('expired');
  });

  it('rejects a pending proposal only', async () => {
    await expect(aiHarness({ db: fakeDb({ ai_tool_calls: [{ data: { id: 'call-1' } }] }) }).reject()).resolves.toEqual({ id: 'call-1', rejected: true });
    await expect(aiHarness({ db: fakeDb({}) }).reject()).rejects.toThrow('already handled');
  });
});

describe('alerts: from the numbers, no model', () => {
  it('adds up what is overdue after part payments', async () => {
    const db = fakeDb({
      invoices: [{ data: [{ ...INVOICE, due_date: '2026-12-01', customer: { name: 'Nile', phone: null } }] }, { data: [] }],
      'rpc:business_summary': [{ data: { expenses: 500, collected: 100, collection_rate: 40, revenue: 1000 } }],
      businesses: [{ data: { default_currency: 'EGP' } }],
    });
    const r = await aiHarness({ db }).alerts();
    expect(r.alerts.map((a: any) => a.type)).toEqual(['overdue_invoices', 'cash_flow_warning', 'low_collection_rate']);
    expect(r.alerts[0].data).toMatchObject({ total: 600, count: 1 });
  });

  it('stays quiet when nothing is wrong, and never invents a 0% collection rate', async () => {
    const r = await aiHarness({ db: fakeDb({ 'rpc:business_summary': [{ data: { expenses: 0, collected: 0, collection_rate: null } }] }) }).alerts();
    expect(r.alerts).toEqual([]);
  });
});

describe('parse invoice from speech', () => {
  const db = () => fakeDb({
    customers: [{ data: [{ id: 'c1', name: 'Nile Imports' }] }],
    products: [{ data: [{ id: 'p1', name: 'Fresh Mango', unit_price: 400 }] }],
    businesses: [{ data: { default_currency: 'EGP', default_vat_rate: 0 } }],
  });

  it('still drafts from known names and prices when the model is off', async () => {
    const r = await aiHarness({ db: db() }).parseInvoice('fresh mango for nile imports');
    expect(r).toMatchObject({ degraded: true, saved: false, missingFields: [], draft: { customerId: 'c1', vatRate: 0, items: [{ unitPrice: 400 }] } });
  });

  it('drops a customer id the model made up', async () => {
    const agent = { ready: () => true, meter: jest.fn(), complete: jest.fn().mockResolvedValue({ content: JSON.stringify({ customerId: 'made-up', customerName: 'Ghost', items: [{ description: 'Onion', quantity: 2, unitPrice: null }] }) }) };
    const r = await aiHarness({ db: db(), agent }).parseInvoice('two onions for ghost');
    expect(r.draft.customerId).toBeNull();
    expect(r.missingFields).toEqual(['customer_not_in_list', 'price']);
  });
});

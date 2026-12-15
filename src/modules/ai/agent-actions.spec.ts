import { BadRequestException } from '@nestjs/common';
import { AgentActionsService, AGENT_ACTIONS } from './agent-actions.service';
import { AiService } from './ai.service';

const B = '02bd3679-918a-4bc4-9508-856f4738a51c';
const U = '05b156fb-a093-4d2e-ad72-da074bb59b6a';
const ID = 'e1000000-0000-0000-0000-000000000001';

function make() {
  const customers = { create: jest.fn().mockResolvedValue({ id: ID }), update: jest.fn().mockResolvedValue({}) };
  const crm = {
    convertLead: jest.fn(), createDeal: jest.fn(), moveDeal: jest.fn(), createActivity: jest.fn(), updateActivity: jest.fn(), dealToProject: jest.fn(),
  };
  const work = { createTask: jest.fn(), updateTask: jest.fn(), addComment: jest.fn() };
  const hr = { decideLeave: jest.fn() };
  const social = { send: jest.fn(), updateConversation: jest.fn() };
  const commerce = { addStock: jest.fn().mockResolvedValue({ movement: {}, product: { stock_qty: 10 } }) };
  const recurring = { create: jest.fn(), update: jest.fn() };
  const budgets = { create: jest.fn(), update: jest.fn() };
  const existing = [{ id: 'bud-1', category: 'Fuel' }];
  const supabase = { forUser: () => ({ from: () => ({ select: () => ({ eq: async () => ({ data: existing }) }) }) }) };
  const proposals = { create: jest.fn() };
  const svc = new AgentActionsService(supabase as any, customers as any, crm as any, work as any, hr as any, social as any, commerce as any, recurring as any, budgets as any, proposals as any);
  return { svc, customers, crm, work, hr, social, commerce, recurring, budgets };
}

describe('AiService.allowedActions', () => {
  it('gives owners everything, sales only CRM/chat, viewers nothing', () => {
    expect(AiService.allowedActions('owner')).toEqual(expect.arrayContaining([...AGENT_ACTIONS, 'create_invoice']));
    expect(AiService.allowedActions('sales')).toContain('move_deal');
    expect(AiService.allowedActions('sales')).not.toContain('record_payment');
    expect(AiService.allowedActions('sales')).not.toContain('decide_leave');
    expect(AiService.allowedActions('accountant')).not.toContain('reply_to_chat');
    expect(AiService.allowedActions('sales')).toEqual(expect.arrayContaining(['update_task_status', 'add_task_comment']));
    expect(AiService.allowedActions('accountant')).toEqual(expect.arrayContaining(['create_task', 'update_task_status', 'add_task_comment']));
    expect(AiService.allowedActions('viewer')).toEqual([]);
    expect(AiService.allowedActions(null)).toEqual([]);
  });
});

describe('AgentActionsService.execute', () => {
  it('creates a lead owned by the person who confirmed it', async () => {
    const { svc, customers } = make();
    await svc.execute('t', U, B, 'create_lead', { name: ' Mona ', phone: '010', source: 'instagram', estimated_value: '1500' });
    expect(customers.create).toHaveBeenCalledWith('t', B, expect.objectContaining({
      name: 'Mona', lifecycleStage: 'lead', leadStatus: 'new', source: 'instagram', estimatedValue: 1500, ownerUserId: U,
    }));
  });

  it('drops an unknown lead source instead of storing model text', async () => {
    const { svc, customers } = make();
    await svc.execute('t', U, B, 'create_lead', { name: 'X', source: 'my cousin' });
    expect(customers.create.mock.calls[0][2].source).toBeUndefined();
  });

  it('refuses a deal stage outside the pipeline', async () => {
    const { svc, crm } = make();
    await expect(svc.execute('t', U, B, 'move_deal', { deal_id: ID, stage: 'closed' })).rejects.toBeInstanceOf(BadRequestException);
    expect(crm.moveDeal).not.toHaveBeenCalled();
  });

  it('refuses ids that are not UUIDs', async () => {
    const { svc, social } = make();
    await expect(svc.execute('t', U, B, 'reply_to_chat', { conversation_id: '../x', text: 'hi' })).rejects.toBeInstanceOf(BadRequestException);
    expect(social.send).not.toHaveBeenCalled();
  });

  it('schedules a follow-up at the exact time with a safe kind', async () => {
    const { svc, crm } = make();
    await svc.execute('t', U, B, 'schedule_follow_up', { title: 'Call Mona', due_at: '2026-12-15T10:00:00+02:00', kind: 'telepathy', customer_id: ID });
    expect(crm.createActivity).toHaveBeenCalledWith('t', U, B, expect.objectContaining({
      title: 'Call Mona', kind: 'follow_up', customerId: ID, dueAt: '2026-12-15T08:00:00.000Z',
    }));
  });

  it('logs past activity as done and decides leave only with a valid decision', async () => {
    const { svc, crm, hr } = make();
    await svc.execute('t', U, B, 'log_activity', { kind: 'call', title: 'Intro call' });
    expect(crm.createActivity.mock.calls[0][3]).toEqual(expect.objectContaining({ logged: true, kind: 'call' }));
    await expect(svc.execute('t', U, B, 'decide_leave', { leave_id: ID, decision: 'maybe' })).rejects.toBeInstanceOf(BadRequestException);
    await svc.execute('t', U, B, 'decide_leave', { leave_id: ID, decision: 'approved' });
    expect(hr.decideLeave).toHaveBeenCalledWith('t', B, ID, { decision: 'approved' });
  });
});

describe('AgentActionsService task actions', () => {
  it('creates a task in a project for a teammate, dropping a bad date and estimate', async () => {
    const { svc, work } = make();
    await svc.execute('t', U, B, 'create_task', {
      title: ' Ship v2 ', project_id: ID, assignee_user_id: ID, due_date: 'next week', start_date: '2026-12-16', estimate_minutes: -5, priority: 'whenever',
    });
    expect(work.createTask).toHaveBeenCalledWith('t', U, B, expect.objectContaining({
      title: 'Ship v2', projectId: ID, assigneeUserId: ID, dueDate: null, startDate: '2026-12-16', estimateMinutes: null, priority: 'medium',
    }));
  });

  it('assigns to the person who confirmed when no assignee is given', async () => {
    const { svc, work } = make();
    await svc.execute('t', U, B, 'create_task', { title: 'Call back' });
    expect(work.createTask.mock.calls[0][3].assigneeUserId).toBe(U);
  });

  it('moves a task only to a real status', async () => {
    const { svc, work } = make();
    await expect(svc.execute('t', U, B, 'update_task_status', { task_id: ID, status: 'finished' })).rejects.toBeInstanceOf(BadRequestException);
    await svc.execute('t', U, B, 'update_task_status', { task_id: ID, status: 'done' });
    expect(work.updateTask).toHaveBeenCalledWith('t', B, ID, { status: 'done' });
  });

  it('comments as the confirming person and refuses an empty comment', async () => {
    const { svc, work } = make();
    await expect(svc.execute('t', U, B, 'add_task_comment', { task_id: ID, body: '   ' })).rejects.toBeInstanceOf(BadRequestException);
    await svc.execute('t', U, B, 'add_task_comment', { task_id: ID, body: ' Done, sent to client ' });
    expect(work.addComment).toHaveBeenCalledWith('t', U, B, ID, { body: 'Done, sent to client' });
  });
});

describe('AgentActionsService.assign_conversation', () => {
  it('assigns through the inbox service (RLS + database guard) and refuses bad ids', async () => {
    const { svc, social } = make();
    await expect(svc.execute('t', U, B, 'assign_conversation', { conversation_id: ID, user_id: 'Mona' })).rejects.toBeInstanceOf(BadRequestException);
    await svc.execute('t', U, B, 'assign_conversation', { conversation_id: ID, user_id: U });
    expect(social.updateConversation).toHaveBeenCalledWith('t', B, ID, { assignedUserId: U });
    expect(AiService.allowedActions('sales')).toContain('assign_conversation');
    expect(AiService.allowedActions('accountant')).not.toContain('assign_conversation');
  });
});

describe('AgentActionsService.start_project_from_deal', () => {
  it('runs deal → project for owners/admins only, with checked dates', async () => {
    const { svc, crm } = make();
    await expect(svc.execute('t', U, B, 'start_project_from_deal', { deal_id: 'nope' })).rejects.toBeInstanceOf(BadRequestException);
    await svc.execute('t', U, B, 'start_project_from_deal', { deal_id: ID, name: ' Site build ', due_date: 'tomorrow' });
    expect(crm.dealToProject).toHaveBeenCalledWith('t', B, ID, { name: 'Site build', startDate: undefined, dueDate: undefined });
    expect(AiService.allowedActions('admin')).toContain('start_project_from_deal');
    expect(AiService.allowedActions('sales')).not.toContain('start_project_from_deal');
    expect(AiService.allowedActions('accountant')).not.toContain('start_project_from_deal');
  });
});

describe('AgentActionsService recurring invoices', () => {
  it('creates a checked schedule and pauses through the same service', async () => {
    const { svc, recurring } = make();
    await expect(svc.execute('t', U, B, 'create_recurring_invoice', { customer_id: ID, frequency: 'monthly', items: [{ description: 'Retainer', quantity: 0, unit_price: 10 }] }))
      .rejects.toBeInstanceOf(BadRequestException);
    await svc.execute('t', U, B, 'create_recurring_invoice', {
      customer_id: ID, frequency: 'monthly', start_date: '2099-01-31', issue_as: 'draft', items: [{ description: ' Retainer ', quantity: 1, unit_price: 1500 }] });
    expect(recurring.create).toHaveBeenCalledWith('t', B, expect.objectContaining({
      customerId: ID, name: 'Retainer', frequency: 'monthly', startDate: '2099-01-31', issueAs: 'draft',
      items: [{ description: 'Retainer', quantity: 1, unitPrice: 1500 }] }));
    await svc.execute('t', U, B, 'set_recurring_invoice_status', { recurring_id: ID, status: 'paused' });
    expect(recurring.update).toHaveBeenCalledWith('t', B, ID, { status: 'paused' });
    expect(AiService.allowedActions('accountant')).toContain('create_recurring_invoice');
    expect(AiService.allowedActions('sales')).not.toContain('create_recurring_invoice');
  });
});

describe('AgentActionsService.set_customer_reminders', () => {
  it('opts a customer out through the customers service; needs a real boolean', async () => {
    const { svc, customers } = make();
    await expect(svc.execute('t', U, B, 'set_customer_reminders', { customer_id: ID, enabled: 'no' })).rejects.toBeInstanceOf(BadRequestException);
    await svc.execute('t', U, B, 'set_customer_reminders', { customer_id: ID, enabled: false });
    expect(customers.update).toHaveBeenCalledWith('t', B, ID, { paymentReminders: false });
    expect(AiService.allowedActions('accountant')).toContain('set_customer_reminders');
    expect(AiService.allowedActions('sales')).not.toContain('set_customer_reminders');
  });
});

describe('AgentActionsService.set_budget', () => {
  it('updates the same category budget (any case) or adds a new one', async () => {
    const { svc, budgets } = make();
    await expect(svc.execute('t', U, B, 'set_budget', { category: 'Fuel', amount: -5 })).rejects.toBeInstanceOf(BadRequestException);
    await svc.execute('t', U, B, 'set_budget', { category: 'fuel', amount: 2000, alert_pct: 90 });
    expect(budgets.update).toHaveBeenCalledWith('t', B, 'bud-1', { amount: 2000, alertPct: 90, active: true });
    await svc.execute('t', U, B, 'set_budget', { amount: 9000 });
    expect(budgets.create).toHaveBeenCalledWith('t', B, { category: null, amount: 9000, alertPct: undefined });
    expect(AiService.allowedActions('accountant')).toContain('set_budget');
    expect(AiService.allowedActions('sales')).not.toContain('set_budget');
  });
});

describe('AgentActionsService.adjust_stock', () => {
  it('calls commerce.addStock with defaults and refuses zero or non-UUID', async () => {
    const { svc, commerce } = make();
    await expect(svc.execute('t', U, B, 'adjust_stock', { product_id: ID, qty_change: 0 })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.execute('t', U, B, 'adjust_stock', { product_id: 'not-uuid', qty_change: 5 })).rejects.toBeInstanceOf(BadRequestException);
    await svc.execute('t', U, B, 'adjust_stock', { product_id: ID, qty_change: -3, reason: 'adjustment', note: 'sold out' });
    expect(commerce.addStock).toHaveBeenCalledWith('t', B, {
      productId: ID, qtyChange: -3, reason: 'adjustment', note: 'sold out',
    });
  });

  it('defaults reason to adjustment and allows purchase/return', async () => {
    const { svc, commerce } = make();
    await svc.execute('t', U, B, 'adjust_stock', { product_id: ID, qty_change: 10 });
    expect(commerce.addStock.mock.calls[0][2].reason).toBe('adjustment');
    await svc.execute('t', U, B, 'adjust_stock', { product_id: ID, qty_change: 10, reason: 'purchase' });
    expect(commerce.addStock.mock.calls[1][2].reason).toBe('purchase');
  });

  it('staff may adjust stock, viewers and sales cannot', () => {
    expect(AiService.allowedActions('staff')).toContain('adjust_stock');
    expect(AiService.allowedActions('owner')).toContain('adjust_stock');
    expect(AiService.allowedActions('sales')).not.toContain('adjust_stock');
    expect(AiService.allowedActions('viewer')).not.toContain('adjust_stock');
  });
});

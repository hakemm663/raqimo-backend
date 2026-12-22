import { AutomationService, conditionHolds, merge, onboardingMarker, stageFor } from './automation.service';
import { fakeDb, eqOf, Op, Reply } from './testing/fake-db';

const B = '0b000000-0000-0000-0000-00000000000b';
const OWNER = '0a000000-0000-0000-0000-0000000000aa';
const SALES = '05000000-0000-0000-0000-000000000005';
const STAFF = '05000000-0000-0000-0000-0000000000f1';
const DEAL = 'd0000000-0000-0000-0000-0000000000d1';
const INV = '10000000-0000-0000-0000-000000000001';
const CUST = 'c0000000-0000-0000-0000-0000000000c1';
const TPL = 'e0000000-0000-0000-0000-0000000000e1';

interface World {
  deal?: any; invoice?: any; customer?: any;
  templates?: any[] | 'missing';
  marker?: boolean;
  projectId?: string | null;
  existingTaskRefs?: Set<string>;
  openDeals?: any[]; closedDeals?: any[];
  /** business_events kinds already written for the deal (per-trigger markers). */
  markers?: string[];
  /** stage_changed events (who moved the deal to won). */
  wonEvents?: any[];
  dealInsertConflict?: boolean;
  projectTaskTitles?: string[];
}

function setup(w: World) {
  const tasksInserted: any[] = [];
  const { client, log } = fakeDb((op: Op): Reply | undefined => {
    const one = (row: any) => ({ data: row ?? null });
    switch (op.table) {
      case 'businesses': return one({ owner_id: OWNER, business_type: 'agency' });
      case 'deals':
        if (op.action === 'insert' && w.dealInsertConflict) return { error: { code: '23505', message: 'duplicate key value violates unique constraint "deals_ai_sales_open_uq"' } };
        if (op.action === 'insert') return one({ id: 'new-deal', title: op.payload.title, stage: op.payload.stage, owner_user_id: op.payload.owner_user_id });
        if (op.action === 'update') {
          if (w.deal) w.deal.stage = op.payload.stage;
          return one({ ...(w.deal ?? w.openDeals?.[0]), stage: op.payload.stage });
        }
        if (op.filters.some(([f, a]) => f === 'in' && a[0] === 'stage' && a[1].includes('won'))) return { data: w.closedDeals ?? [] };
        if (op.filters.some(([f]) => f === 'in')) return { data: w.openDeals ?? [] };
        if (op.filters.some(([f]) => f === 'maybeSingle')) return one(w.deal);
        return { data: w.deal ? [w.deal] : [] };
      case 'invoices': return one(w.invoice);
      case 'customers': return op.action === 'select' ? one(w.customer ?? { id: CUST, name: 'Hana Studio', lifecycle_stage: 'lead', company_id: null }) : {};
      case 'task_templates':
        if (w.templates === 'missing') return { error: { code: 'PGRST205', message: "Could not find the table 'public.task_templates' in the schema cache" } };
        {
          const inF = op.filters.find(([f, a]) => f === 'in' && a[0] === 'trigger');
          return { data: (w.templates ?? []).filter((t: any) => !inF || inF[1][1].includes(t.trigger)) };
        }
      case 'business_events': {
        if (op.action === 'insert') { (w.markers = w.markers ?? []).push(op.payload.kind); return {}; }
        if (op.filters.some(([f, a]) => f === 'in' && a[0] === 'kind')) return { data: w.wonEvents ?? [] };
        const kind = eqOf(op, 'kind');
        return { data: w.marker || (w.markers ?? []).includes(kind) ? [{ id: 1 }] : [] };
      }
      case 'projects':
        if (op.action === 'insert') { w.projectId = 'p-new'; return { data: { id: 'p-new' } }; }
        return { data: w.projectId ? [{ id: w.projectId }] : [] };
      case 'tasks':
        if (op.action === 'insert') {
          if (w.existingTaskRefs?.has(op.payload.import_ref)) return { error: { code: '23505', message: 'duplicate' } };
          w.existingTaskRefs = w.existingTaskRefs ?? new Set(); w.existingTaskRefs.add(op.payload.import_ref);
          tasksInserted.push(op.payload);
          return {};
        }
        return { data: (w.projectTaskTitles ?? []).map((title) => ({ title })) };
      case 'business_members':
        if (op.filters.some(([f]) => f === 'maybeSingle')) {
          const roles: Record<string, string> = { [OWNER]: 'owner', [SALES]: 'sales', [STAFF]: 'staff' };
          return one(roles[eqOf(op, 'user_id')] ? { role: roles[eqOf(op, 'user_id')] } : null);
        }
        if (op.filters.some(([f]) => f === 'in')) return { data: [{ user_id: SALES, display_name: 'Sara' }, { user_id: STAFF, display_name: 'Omar' }] };
        return { data: [
          { user_id: OWNER, role: 'owner', display_name: 'Owner', job_title: null },
          { user_id: SALES, role: 'sales', display_name: 'Sara', job_title: 'Account manager' },
          { user_id: STAFF, role: 'staff', display_name: 'Omar', job_title: 'Designer' },
        ] };
      default: return { data: [] };
    }
  });
  const supabase = { admin: () => client } as any;
  const notifications = { sendToUser: jest.fn().mockResolvedValue(undefined), pushPending: jest.fn().mockResolvedValue(0) } as any;
  const audit = { record: jest.fn() } as any;
  // Real template + assignment services over the same fake client.
  const { TaskTemplatesService } = jest.requireActual('../work/task-templates.service');
  const { SmartAssignService } = jest.requireActual('../work/smart-assign.service');
  const templates = new TaskTemplatesService(supabase, audit);
  const assign = new SmartAssignService(supabase, audit);
  const svc = new AutomationService(supabase, notifications, templates, assign, audit);
  return { svc, log, notifications, audit, tasksInserted, w };
}

const template = (items: any[], trigger = 'deal_won', id = TPL) => ({ id, business_id: B, name: `Onboarding ${trigger}`, trigger, active: true, items });
const OWNER_RUN = { source: 'manual' as const, actorUserId: OWNER };
const ITEMS = [
  { title: 'Welcome call', role: 'sales', due_days: 0, priority: 'high' },
  { title: 'Design kit', role: 'staff', job_title: 'designer', due_days: 2 },
  { title: 'Bookkeeping', role: 'accountant', due_days: 1 },
];
const wonDeal = () => ({ id: DEAL, title: 'Raqimo Pro for Hana', stage: 'won', value: 1199, customer_id: CUST, owner_user_id: SALES, expected_close: null, invoice_id: null });

describe('stageFor (SPEC §5 stage alignment)', () => {
  it('fit = qualified, offer recommended = proposal, ready to buy = negotiation', () => {
    expect(stageFor({ fit: 'fit', stage: 'qualified' })).toBe('qualified');
    expect(stageFor({ fit: 'fit', stage: 'qualified', offer: 'Raqimo Pro' })).toBe('proposal');
    expect(stageFor({ fit: 'fit', stage: 'ready_to_buy' })).toBe('negotiation');
  });
});

describe('conditionHolds', () => {
  it('unconditional items always apply', () => expect(conditionHolds(null, {})).toBe(true));
  it('a yes answer or the invoice text mentioning the keyword makes it apply', () => {
    expect(conditionHolds('wants_social_setup', { answers: { wants_social_setup: 'نعم' } })).toBe(true);
    expect(conditionHolds('wants_social_setup', { text: 'Raqimo Business 2,999 \n Social setup 3,000' })).toBe(true);
    expect(conditionHolds('wants_social_setup', { answers: { wants_social_setup: 'no' }, text: 'Raqimo Pro' })).toBe(false);
  });
});

describe('AutomationService.onDealWon', () => {
  it('does nothing until the business has an onboarding template (opt-in)', async () => {
    const { svc, log } = setup({ deal: wonDeal(), templates: [] });
    await expect(svc.onDealWon(B, DEAL, OWNER_RUN)).resolves.toEqual({ skipped: 'no_templates' });
    expect(log.some((o) => o.action !== 'select')).toBe(false);
  });

  it('skips cleanly while the task_templates migration is not applied', async () => {
    const { svc } = setup({ deal: wonDeal(), templates: 'missing' });
    await expect(svc.onDealWon(B, DEAL, OWNER_RUN)).resolves.toEqual({ skipped: 'templates_unavailable' });
  });

  it('refuses deals that are not won', async () => {
    const { svc } = setup({ deal: { ...wonDeal(), stage: 'proposal' }, templates: [template(ITEMS)] });
    await expect(svc.onDealWon(B, DEAL, OWNER_RUN)).resolves.toEqual({ skipped: 'not_won' });
  });

  it('creates the project, template tasks assigned by role, marker, audit and ONE owner summary', async () => {
    const { svc, log, notifications, audit, tasksInserted } = setup({ deal: wonDeal(), templates: [template(ITEMS)], projectId: null });
    const r = await svc.onDealWon(B, DEAL, { source: 'deal_won', actorUserId: OWNER });
    expect(r).toEqual({ projectId: 'p-new', projectCreated: true, tasksCreated: 3, fallbacks: 1 });

    const project = log.find((o) => o.table === 'projects' && o.action === 'insert')!;
    expect(project.payload).toMatchObject({ business_id: B, deal_id: DEAL, customer_id: CUST, owner_user_id: SALES, import_ref: `deal:${DEAL}`, budget: 1199 });

    expect(tasksInserted.map((t) => [t.title, t.assignee_user_id, t.import_ref])).toEqual([
      ['Welcome call', SALES, `onb:${DEAL}:${TPL}:0`],
      ['Design kit', STAFF, `onb:${DEAL}:${TPL}:1`],   // job title hint "designer" matches Omar's "Designer"
      ['Bookkeeping', OWNER, `onb:${DEAL}:${TPL}:2`],  // nobody is an accountant → owner, flagged as fallback
    ]);
    for (const t of tasksInserted) expect(t).toMatchObject({ business_id: B, project_id: 'p-new', deal_id: DEAL, created_by: OWNER, tags: ['onboarding'] });

    // Every query is tenant-scoped.
    for (const o of log.filter((x) => ['deals', 'tasks', 'projects', 'business_events', 'task_templates', 'business_members'].includes(x.table) && x.action === 'select')) {
      expect(eqOf(o, 'business_id')).toBe(B);
    }
    const marker = log.find((o) => o.table === 'business_events' && o.action === 'insert')!;
    expect(marker.payload).toMatchObject({ business_id: B, entity_type: 'deals', entity_id: DEAL, kind: onboardingMarker('deal_won') });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'automation.onboarding', businessId: B }));
    expect(notifications.sendToUser).toHaveBeenCalledTimes(1);
    expect(notifications.sendToUser).toHaveBeenCalledWith(OWNER, expect.objectContaining({ titleEn: expect.stringContaining('Onboarding started') }),
      expect.objectContaining({ type: 'general', event: 'project_created', entity_id: 'p-new' }), B);
    expect(notifications.pushPending).toHaveBeenCalled();
  });

  it('is idempotent: a second run (webhook retry) stops at the marker', async () => {
    const { svc, log, notifications } = setup({ deal: wonDeal(), templates: [template(ITEMS)], marker: true });
    await expect(svc.onDealWon(B, DEAL, { source: 'paymob' })).resolves.toEqual({ skipped: 'already_done' });
    expect(log.some((o) => o.action === 'insert')).toBe(false);
    expect(notifications.sendToUser).not.toHaveBeenCalled();
  });

  it('a racing run that finds everything already inserted creates nothing and notifies nobody', async () => {
    const refs = new Set(ITEMS.map((_, n) => `onb:${DEAL}:${TPL}:${n}`));
    const { svc, notifications, tasksInserted } = setup({ deal: wonDeal(), templates: [template(ITEMS)], projectId: 'p-old', existingTaskRefs: refs });
    const r = await svc.onDealWon(B, DEAL, { source: 'sweep' });
    expect(r).toEqual({ projectId: 'p-old', projectCreated: false, tasksCreated: 0, fallbacks: 0 });
    expect(tasksInserted).toHaveLength(0);
    expect(notifications.sendToUser).not.toHaveBeenCalled();
  });

  it('collapses concurrent calls for the same deal into one run', async () => {
    const { svc, tasksInserted } = setup({ deal: wonDeal(), templates: [template(ITEMS)] });
    const [a, b] = await Promise.all([svc.onDealWon(B, DEAL, { source: 'paymob' }), svc.onDealWon(B, DEAL, { source: 'sweep' })]);
    expect(a).toBe(b);
    expect(tasksInserted).toHaveLength(3);
  });

  it('skips conditional steps the customer did not buy, keeps them when the invoice has the line', async () => {
    const items = [{ title: 'Kick-off', role: 'sales', due_days: 1 }, { title: 'Connect Instagram', role: 'staff', job_title: 'Support', due_days: 4, condition: 'wants_social_setup' }];
    const plain = setup({ deal: wonDeal(), templates: [template(items)] });
    await plain.svc.onDealWon(B, DEAL, OWNER_RUN);
    expect(plain.tasksInserted.map((t) => t.title)).toEqual(['Kick-off']);

    const withSocial = setup({ deal: { ...wonDeal(), title: 'Raqimo Business + Social setup' }, templates: [template(items)] });
    await withSocial.svc.onDealWon(B, DEAL, OWNER_RUN);
    expect(withSocial.tasksInserted.map((t) => t.title)).toEqual(['Kick-off', 'Connect Instagram']);
  });

  it('spreads a checklist across people with the same role instead of piling it on one', async () => {
    const items = [{ title: 'A', role: 'staff', due_days: 0 }, { title: 'B', role: 'staff', due_days: 0 }];
    const { svc, tasksInserted } = setup({ deal: wonDeal(), templates: [template(items)] });
    // Only one staff member exists → both go to Omar; with a second staff member they would alternate (see smart-assign spec).
    await svc.onDealWon(B, DEAL, OWNER_RUN);
    expect(tasksInserted.map((t) => t.assignee_user_id)).toEqual([STAFF, STAFF]);
  });
});

describe('AutomationService.onInvoicePaid', () => {
  it('marks the linked deal won, then runs onboarding with deal_won + invoice_paid templates', async () => {
    const deal = { ...wonDeal(), stage: 'proposal', invoice_id: INV };
    const { svc, log } = setup({ deal, invoice: { id: INV, status: 'paid', customer_id: CUST, deal_id: null }, templates: [template(ITEMS)] });
    const r: any = await svc.onInvoicePaid(B, INV, { source: 'paymob' });
    const won = log.find((o) => o.table === 'deals' && o.action === 'update')!;
    expect(won.payload).toEqual({ stage: 'won' });
    expect(eqOf(won, 'business_id')).toBe(B);
    const tplQuery = log.find((o) => o.table === 'task_templates')!;
    expect(tplQuery.filters).toContainEqual(['in', ['trigger', ['deal_won', 'invoice_paid']]]);
    expect(r.tasksCreated).toBe(3);
  });

  it('ignores invoices that are not fully paid or have no deal', async () => {
    const a = setup({ invoice: { id: INV, status: 'partial', customer_id: CUST }, templates: [template(ITEMS)] });
    await expect(a.svc.onInvoicePaid(B, INV, { source: 'manual' })).resolves.toEqual({ skipped: 'not_paid' });
    const b = setup({ invoice: { id: INV, status: 'paid', customer_id: CUST, deal_id: null }, templates: [template(ITEMS)] });
    await expect(b.svc.onInvoicePaid(B, INV, { source: 'manual' })).resolves.toEqual({ skipped: 'no_deal' });
  });
});

describe('AutomationService.onLeadQualified', () => {
  it('opens a qualified deal owned by the lightest sales rep and tells owner + rep', async () => {
    const { svc, log, notifications } = setup({ openDeals: [] });
    const r = await svc.onLeadQualified(B, CUST, { fit: 'fit', fitScore: 82, stage: 'qualified', offer: 'Raqimo Pro' });
    expect(r).toEqual({ action: 'created', dealId: 'new-deal', stage: 'proposal' });
    const ins = log.find((o) => o.table === 'deals' && o.action === 'insert')!;
    expect(log.find((o) => o.table === 'lead_qualifications' && o.action === 'update')!.payload).toEqual({ deal_id: 'new-deal' });
    expect(ins.payload).toMatchObject({ business_id: B, customer_id: CUST, stage: 'proposal', source: 'ai_sales', owner_user_id: SALES, title: 'Hana Studio — Raqimo Pro' });
    expect(log.find((o) => o.table === 'customers' && o.action === 'update')!.payload).toEqual({ lifecycle_stage: 'prospect' });
    expect(notifications.sendToUser).toHaveBeenCalledTimes(2);
    expect(notifications.sendToUser.mock.calls.map((c: any[]) => c[0])).toEqual([OWNER, SALES]);
  });

  it('only moves an existing deal forward, and is silent when nothing changes', async () => {
    const moved = setup({ openDeals: [{ id: DEAL, title: 'x', stage: 'new', owner_user_id: SALES }] });
    await expect(moved.svc.onLeadQualified(B, CUST, { fit: 'fit', stage: 'ready_to_buy' })).resolves.toEqual({ action: 'moved', dealId: DEAL, stage: 'negotiation' });
    expect(moved.notifications.sendToUser.mock.calls[0][2]).toMatchObject({ event: 'lead_ready_to_buy' });
    const same = setup({ openDeals: [{ id: DEAL, title: 'x', stage: 'negotiation', owner_user_id: SALES }] });
    await expect(same.svc.onLeadQualified(B, CUST, { fit: 'fit', stage: 'qualified' })).resolves.toEqual({ action: 'unchanged', dealId: DEAL, stage: 'negotiation' });
    expect(same.notifications.sendToUser).not.toHaveBeenCalled();
    expect(same.log.some((o) => o.table === 'deals' && o.action !== 'select')).toBe(false);
  });

  it('does nothing for not-fit leads or customers whose deal just closed', async () => {
    const a = setup({});
    await expect(a.svc.onLeadQualified(B, CUST, { fit: 'not_fit' })).resolves.toEqual({ skipped: 'not_fit' });
    expect(a.log).toHaveLength(0);
    const b = setup({ openDeals: [], closedDeals: [{ id: DEAL }] });
    await expect(b.svc.onLeadQualified(B, CUST, { fit: 'fit' })).resolves.toEqual({ skipped: 'recently_closed', dealId: DEAL });
  });
});

describe('AutomationService.sweep', () => {
  it('replays recent wins, payments and fit leads through the idempotent handlers', async () => {
    const { svc } = setup({});
    const deal = jest.spyOn(svc, 'onDealWon').mockResolvedValue({ projectId: 'p', projectCreated: true, tasksCreated: 2, fallbacks: 0 } as any);
    const inv = jest.spyOn(svc, 'onInvoicePaid').mockResolvedValue({ skipped: 'already_done' } as any);
    jest.spyOn(svc, 'onLeadQualified').mockResolvedValue({ action: 'created' } as any);
    const supa: any = (svc as any).supabase;
    const { client } = fakeDb((op) => {
      if (op.table === 'task_templates') return { data: [{ business_id: B }, { business_id: B }] };
      if (op.table === 'deals') return { data: [{ id: DEAL, business_id: B }] };
      if (op.table === 'payments') return { data: [{ business_id: B, invoice_id: INV }, { business_id: B, invoice_id: INV }] };
      if (op.table === 'lead_qualifications') return { data: [{ business_id: B, customer_id: CUST, fit: 'fit', fit_score: 70, stage: 'qualified' }] };
      return { data: [] };
    });
    supa.admin = () => client;
    const out = await svc.sweep();
    expect(out).toEqual({ optedIn: 1, dealsWon: 1, invoicesPaid: 0, leadsQualified: 1, errors: 0 });
    expect(deal).toHaveBeenCalledWith(B, DEAL, { source: 'sweep' });
    expect(inv).toHaveBeenCalledTimes(1); // duplicate payment rows for one invoice collapse
  });
});


// ── Review fixes: C1 (opt-in first), M8 (per-trigger markers), K1 (actor), M9 (race), R4 (no duplicate titles) ──

describe('C1 — a tenant that did not opt in is never touched', () => {
  it('invoicePaid: no stage flip, no customer change, no notification, no invoice read', async () => {
    const deal = { ...wonDeal(), stage: 'proposal', invoice_id: INV };
    const { svc, log, notifications } = setup({ deal, invoice: { id: INV, status: 'paid', customer_id: CUST, deal_id: null }, templates: [] });
    await expect(svc.onInvoicePaid(B, INV, { source: 'paymob' })).resolves.toEqual({ skipped: 'no_templates' });
    expect(log.filter((o) => o.action !== 'select')).toEqual([]);
    expect(log.map((o) => o.table)).toEqual(['task_templates']); // the opt-in check is the very first thing
    expect(notifications.sendToUser).not.toHaveBeenCalled();
    expect(deal.stage).toBe('proposal');
  });

  it('sweep: with no opted-in business it reads no deals and no payments at all', async () => {
    const { svc } = setup({});
    const { client, log } = fakeDb((op) => (op.table === 'task_templates' ? { data: [] } : { data: [{ id: DEAL, business_id: 'other-tenant', invoice_id: INV }] }));
    (svc as any).supabase.admin = () => client;
    const won = jest.spyOn(svc, 'onDealWon');
    const paid = jest.spyOn(svc, 'onInvoicePaid');
    const out = await svc.sweep();
    expect(out).toMatchObject({ optedIn: 0, dealsWon: 0, invoicesPaid: 0 });
    expect(log.some((o) => o.table === 'deals' || o.table === 'payments')).toBe(false);
    expect(won).not.toHaveBeenCalled();
    expect(paid).not.toHaveBeenCalled();
  });

  it('sweep: deals and payments queries are scoped to opted-in businesses', async () => {
    const { svc } = setup({});
    const { client, log } = fakeDb((op) => (op.table === 'task_templates' ? { data: [{ business_id: B }] } : { data: [] }));
    (svc as any).supabase.admin = () => client;
    await svc.sweep();
    for (const t of ['deals', 'payments']) {
      expect(log.find((o) => o.table === t)!.filters).toContainEqual(['in', ['business_id', [B]]]);
    }
  });
});

describe('M8 — one marker per trigger', () => {
  const PAID_TPL = 'e0000000-0000-0000-0000-0000000000e2';
  const both = () => [template(ITEMS), template([{ title: 'Send welcome pack', role: 'staff', due_days: 1 }], 'invoice_paid', PAID_TPL)];

  it('a win runs only deal_won checklists (invoice_paid waits for a verified payment)', async () => {
    const { svc, tasksInserted, log } = setup({ deal: wonDeal(), templates: both() });
    await svc.onDealWon(B, DEAL, OWNER_RUN);
    expect(tasksInserted.map((t) => t.title)).toEqual(['Welcome call', 'Design kit', 'Bookkeeping']);
    expect(log.find((o) => o.table === 'task_templates')!.filters).toContainEqual(['in', ['trigger', ['deal_won']]]);
  });

  it('a manual win does not block the invoice_paid checklist when the invoice is paid later', async () => {
    const w: any = { deal: { ...wonDeal(), invoice_id: INV }, invoice: { id: INV, status: 'paid', customer_id: CUST, deal_id: null }, templates: both() };
    const first = setup(w);
    await first.svc.onDealWon(B, DEAL, OWNER_RUN);
    expect(w.markers).toEqual([onboardingMarker('deal_won')]);
    // Later: the payment arrives (same world: markers + tasks persist).
    const later = setup(w);
    const r: any = await later.svc.onInvoicePaid(B, INV, { source: 'paymob' });
    expect(later.tasksInserted.map((t) => t.title)).toEqual(['Send welcome pack']);
    expect(w.markers).toEqual([onboardingMarker('deal_won'), onboardingMarker('invoice_paid')]);
    expect(r).toMatchObject({ tasksCreated: 1 });
    // And a retry of the same payment does nothing.
    const retry = setup(w);
    await expect(retry.svc.onInvoicePaid(B, INV, { source: 'paymob' })).resolves.toEqual({ skipped: 'already_done' });
    expect(retry.tasksInserted).toHaveLength(0);
  });

  it('honours the legacy single marker as "deal_won done"', async () => {
    const { svc, tasksInserted } = setup({ deal: wonDeal(), templates: [template(ITEMS)], markers: ['automation.onboarding'] });
    await expect(svc.onDealWon(B, DEAL, OWNER_RUN)).resolves.toEqual({ skipped: 'already_done' });
    expect(tasksInserted).toHaveLength(0);
  });

  it('merge() combines both runs and reports already_done when neither ran', () => {
    expect(merge({ skipped: 'already_done' }, { skipped: 'no_templates' })).toEqual({ skipped: 'already_done' });
    expect(merge({ projectId: 'p', projectCreated: true, tasksCreated: 2, fallbacks: 1 }, { projectId: 'p', projectCreated: false, tasksCreated: 1, fallbacks: 0 }))
      .toEqual({ projectId: 'p', projectCreated: true, tasksCreated: 3, fallbacks: 1 });
  });
});

describe('K1 — only owner/admin (or the webhook / sweep) start onboarding', () => {
  it('a sales rep winning a deal gets the owner asked, and nothing is created', async () => {
    const { svc, log, notifications } = setup({ deal: wonDeal(), templates: [template(ITEMS)] });
    await expect(svc.onDealWon(B, DEAL, { source: 'deal_won', actorUserId: SALES })).resolves.toEqual({ skipped: 'needs_manager', dealId: DEAL });
    expect(log.some((o) => o.action === 'insert' && o.table !== 'business_events')).toBe(false);
    expect(notifications.sendToUser).toHaveBeenCalledTimes(1);
    expect(notifications.sendToUser).toHaveBeenCalledWith(OWNER, expect.objectContaining({ titleEn: expect.stringContaining('start onboarding?'), bodyEn: expect.stringContaining('Sara') }),
      expect.objectContaining({ event: 'onboarding_needs_approval', action: 'start_onboarding', entity_id: DEAL }), B);
  });

  it('a user path with no actor is treated as not allowed', async () => {
    const { svc, tasksInserted } = setup({ deal: wonDeal(), templates: [template(ITEMS)] });
    await expect(svc.onDealWon(B, DEAL, { source: 'ai' })).resolves.toMatchObject({ skipped: 'needs_manager' });
    expect(tasksInserted).toHaveLength(0);
  });

  it('a non-manager recording the payment does not flip the deal; the owner is asked', async () => {
    const deal = { ...wonDeal(), stage: 'proposal', invoice_id: INV };
    const { svc, log } = setup({ deal, invoice: { id: INV, status: 'paid', customer_id: CUST, deal_id: null }, templates: [template(ITEMS)] });
    await expect(svc.onInvoicePaid(B, INV, { source: 'manual', actorUserId: STAFF })).resolves.toMatchObject({ skipped: 'needs_manager' });
    expect(log.some((o) => o.table === 'deals' && o.action === 'update')).toBe(false);
  });

  it('the sweep does not override the ask when a sales rep won the deal', async () => {
    const { svc } = setup({});
    const { client } = fakeDb((op) => {
      if (op.table === 'task_templates') return { data: [{ business_id: B }] };
      if (op.table === 'deals') return { data: [{ id: DEAL, business_id: B }] };
      if (op.table === 'business_events') return { data: [{ actor_user_id: SALES, data: { to: 'won' } }] };
      if (op.table === 'business_members') return { data: { role: 'sales' } };
      return { data: [] };
    });
    (svc as any).supabase.admin = () => client;
    const won = jest.spyOn(svc, 'onDealWon');
    await svc.sweep();
    expect(won).not.toHaveBeenCalled();
  });

  it('Paymob (no user) runs the chain', async () => {
    const { svc, tasksInserted } = setup({ deal: wonDeal(), templates: [template(ITEMS)] });
    await svc.onDealWon(B, DEAL, { source: 'paymob' });
    expect(tasksInserted).toHaveLength(3);
  });
});

describe('M9 — a racing instance already opened the AI-sales deal', () => {
  it('treats 23505 as "load the existing deal" and moves it forward', async () => {
    const w: any = { openDeals: [], dealInsertConflict: true };
    const { svc, log } = setup(w);
    // The first open-deal read is empty (race), the re-read after the conflict finds theirs.
    let reads = 0;
    const orig = (svc as any).supabase.admin;
    (svc as any).supabase.admin = () => {
      const c = orig();
      return { ...c, from: (t: string) => {
        if (t === 'deals' && reads++ === 1) w.openDeals = [{ id: DEAL, title: 'theirs', stage: 'new', owner_user_id: SALES }];
        return c.from(t);
      } };
    };
    const r = await svc.onLeadQualified(B, CUST, { fit: 'fit', stage: 'ready_to_buy' });
    expect(r).toEqual({ action: 'moved', dealId: DEAL, stage: 'negotiation' });
    expect(log.filter((o) => o.table === 'deals' && o.action === 'insert')).toHaveLength(1);
  });
});

describe('R4 — tasks already in the project are not duplicated', () => {
  it('skips checklist titles the project already has (e.g. from the AI start_onboarding tool)', async () => {
    const { svc, tasksInserted } = setup({ deal: wonDeal(), templates: [template(ITEMS)], projectId: 'p-old', projectTaskTitles: ['welcome CALL '] });
    const r: any = await svc.onDealWon(B, DEAL, OWNER_RUN);
    expect(tasksInserted.map((t) => t.title)).toEqual(['Design kit', 'Bookkeeping']);
    expect(r.tasksCreated).toBe(2);
  });
});

import { describe as describeEvent, eventType, HistoryService } from './history.service';
import { fakeDb, eqOf } from './testing/fake-db';

const B = '0b000000-0000-0000-0000-00000000000b';

describe('history wording', () => {
  it('describes status changes and automation runs in EN and AR', () => {
    expect(describeEvent({ entity_type: 'deals', kind: 'stage_changed', data: { from: 'proposal', to: 'won' } }, 'Hana — Pro'))
      .toEqual({ en: 'Deal "Hana — Pro" moved to won', ar: 'صفقة «Hana — Pro» انتقلت إلى مكسوبة' });
    const auto = describeEvent({ entity_type: 'deals', kind: 'automation.onboarding', data: { projectCreated: true, tasksCreated: 5 } }, 'Hana — Pro');
    expect(auto.en).toBe('Raqimo started onboarding for "Hana — Pro": project created, 5 task(s) assigned');
    expect(auto.ar).toContain('5');
  });
  it('names event types consistently', () => {
    expect(eventType('deals', 'stage_changed')).toBe('deal.stage_changed');
    expect(eventType('deliveries', 'created')).toBe('delivery.created');
    expect(eventType('deals', 'automation.onboarding')).toBe('automation.onboarding');
  });
});

describe('HistoryService.list', () => {
  it('reads business_events under the caller JWT, labels entities and actors, and caps the limit', async () => {
    const { client, log } = fakeDb((op) => {
      if (op.table === 'business_events') return { data: [
        { id: 2, entity_type: 'deals', entity_id: 'd1', kind: 'automation.onboarding', actor_user_id: null, data: { projectId: 'p1', tasksCreated: 3 }, created_at: '2026-12-22T10:00:00Z' },
        { id: 1, entity_type: 'deals', entity_id: 'd1', kind: 'stage_changed', actor_user_id: 'u1', data: { to: 'won' }, created_at: '2026-12-22T09:59:00Z' },
      ] };
      if (op.table === 'deals') return { data: [{ id: 'd1', title: 'Hana — Pro' }] };
      if (op.table === 'business_members') return { data: [{ user_id: 'u1', display_name: 'Mohamed' }] };
      return { data: [] };
    });
    const svc = new HistoryService({ forUser: () => client } as any);
    const items = await svc.list('jwt', B, 500);
    expect(items).toEqual([
      expect.objectContaining({ id: '2', type: 'automation.onboarding', actorKind: 'automation', actor: null, route: 'projects', entityId: 'p1' }),
      expect.objectContaining({ id: '1', type: 'deal.stage_changed', actorKind: 'user', actor: 'Mohamed', route: 'crm', entityId: 'd1', title: 'Deal "Hana — Pro" moved to won' }),
    ]);
    const ev = log.find((o) => o.table === 'business_events')!;
    expect(eqOf(ev, 'business_id')).toBe(B);
    expect(ev.filters).toContainEqual(['limit', [100]]);
    expect(ev.filters).toContainEqual(['neq', ['entity_type', 'webhook']]);
  });
});

describe('history wording for per-trigger onboarding markers (M8)', () => {
  it('describes both trigger markers and routes them to the project', () => {
    expect(describeEvent({ entity_type: 'deals', kind: 'automation.onboarding:deal_won', data: { tasksCreated: 7, projectCreated: true } }, 'Hana').en)
      .toBe('Raqimo started onboarding for "Hana": project created, 7 task(s) assigned');
    expect(describeEvent({ entity_type: 'deals', kind: 'automation.onboarding:invoice_paid', data: { tasksCreated: 2 } }, 'Hana').en)
      .toBe('Payment confirmed for "Hana": Raqimo added 2 next-step task(s)');
    expect(eventType('deals', 'automation.onboarding:invoice_paid')).toBe('automation.onboarding:invoice_paid');
  });
  it('points a per-trigger marker at its project', async () => {
    const { client } = fakeDb((op) => (op.table === 'business_events'
      ? { data: [{ id: 3, entity_type: 'deals', entity_id: 'd1', kind: 'automation.onboarding:invoice_paid', actor_user_id: null, data: { projectId: 'p9', tasksCreated: 1 }, created_at: '2026-12-22T10:00:00Z' }] }
      : { data: [] }));
    const [item] = await new HistoryService({ forUser: () => client } as any).list('jwt', B, 5);
    expect(item).toMatchObject({ route: 'projects', entityId: 'p9', actorKind: 'automation' });
  });
});

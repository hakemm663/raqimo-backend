import type { BusinessRole } from '../../common/decorators/roles.decorator';
import { DayService } from './day.service';
import { ACTIONS, actionsFor, nextStop, TILES, tilesFor, wordsFor } from './workspace.day';
import { BUSINESS_TYPES, ROLE_CAN_WRITE, ROLE_MODULES, TYPE_PRESETS } from './workspace.presets';

const BUSINESS_ROLES = Object.keys(ROLE_MODULES) as BusinessRole[];
const mods = (type: (typeof BUSINESS_TYPES)[number], role: keyof typeof ROLE_MODULES) =>
  ROLE_MODULES[role].filter((m) => m === 'attendance' || TYPE_PRESETS[type].includes(m));

describe('the day by business type and role', () => {
  it('never shows money to an employee, a closed module, or a button that cannot save', () => {
    for (const type of BUSINESS_TYPES) for (const role of BUSINESS_ROLES) {
      const m = mods(type, role);
      const at = `${type}/${role}`;
      for (const t of tilesFor(type, role, m)) {
        if (['sales', 'staff', 'courier', 'cashier'].includes(role)) expect([at, t, !!TILES[t].money]).toEqual([at, t, false]);
        if (TILES[t].module) expect([at, m.includes(TILES[t].module!)]).toEqual([at, true]);
      }
      const acts = actionsFor(type, role, m);
      expect(acts.length).toBeLessThanOrEqual(4);
      for (const a of acts) expect([at, a, ROLE_CAN_WRITE[role].includes(ACTIONS[a].module) && m.includes(ACTIONS[a].module)]).toEqual([at, a, true]);
    }
  });
  it('fits the business: a restaurant sells first, a freelancer invoices first', () => {
    expect(actionsFor('restaurant', 'owner', mods('restaurant', 'owner'))[0]).toBe('sell');
    expect(actionsFor('freelancer', 'owner', mods('freelancer', 'owner'))[0]).toBe('new_invoice');
    expect(actionsFor('retail', 'cashier', mods('retail', 'cashier'))).toEqual(['sell', 'new_customer']);
    expect(actionsFor('retail', 'courier', mods('retail', 'courier'))).toEqual([]);
    expect(wordsFor('restaurant').products.en).toBe('Menu');
  });
  it('sends the courier to the stop already on the road, then the oldest', () => {
    const r = (id: string, status: string, created_at: string) => ({ id, status, created_at });
    expect(nextStop([r('a', 'assigned', '1'), r('b', 'in_transit', '3'), r('c', 'picked_up', '2')])?.id).toBe('b');
    expect(nextStop([r('a', 'assigned', '2'), r('b', 'assigned', '1')])?.id).toBe('b');
    expect(nextStop([r('a', 'delivered', '1')])).toBeNull();
  });
});

describe('DayService', () => {
  const make = (over: Record<string, any> = {}) => {
    const ws = { shape: async () => ({ type: 'retail', currency: 'EGP', modules: over.modules ?? TYPE_PRESETS.retail }), today: jest.fn(async () => ({ ordersToFulfil: 4, lowStock: 0, activeDeliveries: 1, pendingLeave: 0, myOpenTasks: 2 })) };
    const reports = { home: over.home ?? jest.fn(async () => ({ currency_code: 'EGP', invoiced: 3200, collected: 1500, expenses: 0 })) };
    const attention = { list: jest.fn(async () => [{ id: 'x' }]) };
    const hr = { today: jest.fn(async () => ({ state: 'on_shift', currentBreak: null, shift: null, workMode: 'onsite', tasks: { now: [{ id: 't1' }] } })) };
    const deliveries = { list: jest.fn(async () => ({ data: [{ id: 'd1', status: 'assigned', recipient_name: 'Khalid' }] })) };
    const commerce = { currentShift: jest.fn(async () => ({ id: 's1' })) };
    return { svc: new DayService(ws as any, reports as any, attention as any, hr as any, deliveries as any, commerce as any), reports, attention, deliveries, hr };
  };
  it('gives the owner money, counts and what needs him', async () => {
    const { svc, hr } = make();
    const d = await svc.day('t', 'u', 'b', 'owner');
    expect(d.tiles.slice(0, 3)).toMatchObject([{ id: 'sales', value: 3200, kind: 'money' }, { id: 'received', value: 1500 }, { id: 'orders', value: 4, kind: 'count' }]);
    expect(d.next).toHaveLength(1);
    expect(d.now).toBeNull();
    expect(hr.today).not.toHaveBeenCalled();
  });
  it('a failed part is named, not shown as zero', async () => {
    const { svc } = make({ home: jest.fn(async () => { throw new Error('down'); }) });
    const d = await svc.day('t', 'u', 'b', 'owner');
    expect(d.missing).toEqual(['money']);
    expect(d.tiles.some((t) => t.kind === 'money')).toBe(false);
    expect(d.tiles.find((t) => t.id === 'orders')?.value).toBe(4);
  });
  it('gives the courier his next stop and never asks for money or the owner list', async () => {
    const { svc, reports, attention } = make({ modules: ['deliveries', 'tasks', 'attendance'] });
    const d = await svc.day('t', 'u', 'b', 'courier');
    expect(d.now).toMatchObject({ stop: { id: 'd1', name: 'Khalid', left: 1 }, task: { id: 't1' }, clock: { state: 'on_shift', onBreak: false }, till: null });
    expect(reports.home).not.toHaveBeenCalled();
    expect(attention.list).not.toHaveBeenCalled();
  });
});

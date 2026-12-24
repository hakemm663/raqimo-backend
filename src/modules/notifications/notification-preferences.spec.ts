import { groupOf, readPreferences, shouldPush } from './notification-preferences';
import { NotificationsService } from './notifications.service';

const at = (cairo: string) => new Date(`2026-12-24T${cairo}:00+02:00`);

describe('notification preferences', () => {
  it('puts every kind of news in the topic a person expects', () => {
    expect(['payment_link_paid', 'invoice_viewed', 'order_new', 'delivery_failed', 'task_assigned', 'leave_requested', 'deal_won', 'social_message', 'stock_low', 'welcome'].map(groupOf))
      .toEqual(['money', 'money', 'orders', 'deliveries', 'tasks', 'team', 'customers', 'messages', 'stock', 'account']);
  });
  it('drops anything broken instead of silencing a phone', () => {
    expect(readPreferences(null)).toEqual({ muted: [], quiet: null });
    expect(readPreferences({ muted: ['tasks', 'nope'], quiet: { from: '25:00', to: '08:00' } })).toEqual({ muted: ['tasks'], quiet: null });
  });
  it('quiet hours cross midnight in Cairo time', () => {
    const p = readPreferences({ quiet: { from: '22:00', to: '08:00' } });
    expect(['21:59', '22:00', '03:00', '08:00'].map((t) => shouldPush('order_new', p, at(t)))).toEqual([true, false, false, true]);
    const day = readPreferences({ quiet: { from: '13:00', to: '15:00' } });
    expect(['12:59', '14:00', '15:00'].map((t) => shouldPush('order_new', day, at(t)))).toEqual([true, false, true]);
  });
  it('a muted topic is not pushed but stays in the inbox', async () => {
    const insert = jest.fn(() => ({ select: () => ({ maybeSingle: async () => ({ data: { id: 'n1' }, error: null }) }) }));
    const read = (data: unknown) => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data }) }) }) });
    const from = (t: string) => (t === 'notifications' ? { insert } : read({ notification_prefs: { muted: ['money'] } }));
    const svc = new NotificationsService({ admin: () => ({ from }) } as any);
    const send = jest.fn();
    Object.assign(svc, { ready: true, fcm: { sendEachForMulticast: send } });
    await svc.sendToUser('u', { titleEn: 'a', titleAr: 'a', bodyEn: 'b', bodyAr: 'b' }, { type: 'payment_received' }, 'b1');
    expect(insert).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });
});

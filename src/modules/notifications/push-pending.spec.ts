import { NotificationsService } from './notifications.service';
import { PushFlushInterceptor } from './push-flush.interceptor';
import { lastValueFrom, of } from 'rxjs';

describe('NotificationsService.pushPending', () => {
  it('claims queued rows and pushes each with its action payload', async () => {
    const rows = [
      { id: 'n1', user_id: 'u1', business_id: 'b1', type: 'delivery_failed', title_en: 'T', title_ar: 'ت', body_en: 'B', body_ar: 'ب', data: { route: 'deliveries', entity_id: 'd1', action: 'reschedule_delivery' } },
    ];
    const rpc = jest.fn().mockResolvedValue({ data: rows, error: null });
    const svc = new NotificationsService({ admin: () => ({ rpc }) } as any);
    const push = jest.spyOn(svc as any, 'push').mockResolvedValue(undefined);
    await expect(svc.pushPending(10)).resolves.toBe(1);
    expect(rpc).toHaveBeenCalledWith('claim_pending_pushes', { p_limit: 10 });
    expect(push).toHaveBeenCalledWith('u1', { titleEn: 'T', titleAr: 'ت', bodyEn: 'B', bodyAr: 'ب' },
      { notification_id: 'n1', type: 'delivery_failed', business_id: 'b1', route: 'deliveries', entity_id: 'd1', action: 'reschedule_delivery' });
  });

  it('returns 0 (never throws) when the queue cannot be claimed', async () => {
    const svc = new NotificationsService({ admin: () => ({ rpc: async () => ({ data: null, error: { message: 'down' } }) }) } as any);
    await expect(svc.pushPending()).resolves.toBe(0);
  });
});

describe('PushFlushInterceptor', () => {
  const ctx = (method: string) => ({ switchToHttp: () => ({ getRequest: () => ({ method }) }) }) as any;

  it('flushes after writes and returns the handler value', async () => {
    const pushPending = jest.fn().mockResolvedValue(2);
    const out = await lastValueFrom(new PushFlushInterceptor({ pushPending } as any).intercept(ctx('POST'), { handle: () => of({ ok: 1 }) }));
    expect(out).toEqual({ ok: 1 });
    expect(pushPending).toHaveBeenCalledTimes(1);
  });

  it('does nothing on reads', async () => {
    const pushPending = jest.fn();
    await lastValueFrom(new PushFlushInterceptor({ pushPending } as any).intercept(ctx('GET'), { handle: () => of(1) }));
    expect(pushPending).not.toHaveBeenCalled();
  });
});

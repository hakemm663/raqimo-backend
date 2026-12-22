jest.mock('../../config/env', () => ({
  loadEnv: () => ({ META_APP_ID: '111', META_APP_SECRET: 's', META_VERIFY_TOKEN: 'v', SOCIAL_TOKEN_KEY: 'a'.repeat(64), API_PUBLIC_URL: 'https://api.test', META_GRAPH_VERSION: 'v26.0' }),
}));

import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { MetaConnectService } from './meta-connect.service';

const B = '7031393b-e9f7-4512-9d3e-35ba4f8f9cd9';
const CH = '0b7d5f3e-1111-4222-8333-444455556666';

function make(opts: { autonomy?: string; post?: any } = {}) {
  const inserts: any[] = [];
  const updates: any[] = [];
  const from = (table: string) => {
    const o: any = { table, method: 'select', args: [] };
    const q: any = new Proxy({}, {
      get(_t, prop: string) {
        const answer = () => {
          if (table === 'social_channels') return { data: [{ id: CH, platform: 'messenger', status: 'active' }], error: null };
          if (table === 'business_profiles') return { data: opts.autonomy ? { ai_autonomy: opts.autonomy } : null, error: null };
          if (table === 'social_posts' && o.method === 'insert') return { data: { id: 'p1', ...o.args[0] }, error: null };
          if (table === 'social_posts' && o.method === 'update') return { data: { id: 'p1', ...(opts.post ?? {}), ...o.args[0] }, error: null };
          if (table === 'social_posts') return { data: opts.post ?? null, error: null };
          return { data: null, error: null };
        };
        if (prop === 'then') return (res: any, rej: any) => Promise.resolve(answer()).then(res, rej);
        if (prop === 'single' || prop === 'maybeSingle') return () => Promise.resolve(answer());
        return (...args: any[]) => { if (prop === 'insert') { o.method = 'insert'; o.args = args; inserts.push({ table, row: args[0] }); } if (prop === 'update') { o.method = 'update'; o.args = args; updates.push({ table, row: args[0] }); } return q; };
      },
    });
    return q;
  };
  const svc = new MetaConnectService({ forUser: () => ({ from }), admin: () => ({ from }) } as any);
  const publish = jest.spyOn(svc as any, 'publish').mockResolvedValue({ id: 'p1', status: 'published' });
  jest.spyOn(svc as any, 'validateTargets').mockResolvedValue(undefined);
  return { svc, inserts, updates, publish };
}

const future = () => new Date(Date.now() + 3600_000).toISOString();

describe('POST /social/posts modes', () => {
  it('draft (default) saves, publishes nothing — sales allowed', async () => {
    const { svc, inserts, publish } = make();
    const p = await svc.createPost('t', B, { caption: 'Hello' }, { role: 'sales', actor: 'user' });
    expect(p.status).toBe('draft');
    expect(inserts[0].row).toMatchObject({ business_id: B, status: 'draft', scheduled_at: null });
    expect(publish).not.toHaveBeenCalled();
  });

  it('sales cannot publish or schedule (a schedule auto-publishes)', async () => {
    const { svc, publish, inserts } = make();
    await expect(svc.createPost('t', B, { caption: 'x', channelIds: [CH], mode: 'publish' }, { role: 'sales' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.createPost('t', B, { caption: 'x', channelIds: [CH], mode: 'schedule', scheduledAt: future() }, { role: 'sales' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.createPost('t', B, { caption: 'x', channelIds: [CH], mode: 'publish' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(publish).not.toHaveBeenCalled();
    expect(inserts).toHaveLength(0);
  });

  it('schedule needs channels and a future time', async () => {
    const { svc } = make();
    await expect(svc.createPost('t', B, { caption: 'x', mode: 'schedule', scheduledAt: future() }, { role: 'admin' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.createPost('t', B, { caption: 'x', channelIds: [CH], mode: 'schedule', scheduledAt: new Date(Date.now() - 1000).toISOString() }, { role: 'admin' })).rejects.toBeInstanceOf(BadRequestException);
    const ok = make();
    const p = await ok.svc.createPost('t', B, { caption: 'x', channelIds: [CH], mode: 'schedule', scheduledAt: future() }, { role: 'admin' });
    expect(p.status).toBe('scheduled');
    expect(ok.publish).not.toHaveBeenCalled();
  });

  it('admin publish inserts then publishes once', async () => {
    const { svc, publish } = make();
    const p = await svc.createPost('t', B, { caption: 'Launch', channelIds: [CH], mode: 'publish' }, { role: 'admin', actor: 'user' });
    expect(publish).toHaveBeenCalledWith('p1');
    expect(p).toEqual({ id: 'p1', status: 'published' });
  });

  it('the AI may publish only when ai_autonomy is auto (read from the DB)', async () => {
    for (const autonomy of [undefined, 'suggest', 'approve']) {
      const { svc, publish } = make({ autonomy });
      await expect(svc.createPost('t', B, { caption: 'x', channelIds: [CH], mode: 'publish' }, { role: 'owner', actor: 'ai' }))
        .rejects.toMatchObject({ response: { error: 'ai_autonomy_requires_approval' } });
      expect(publish).not.toHaveBeenCalled();
    }
    const auto = make({ autonomy: 'auto' });
    await auto.svc.createPost('t', B, { caption: 'x', channelIds: [CH], mode: 'publish' }, { role: 'owner', actor: 'ai' });
    expect(auto.publish).toHaveBeenCalled();
  });

  it('PATCH with scheduledAt is admin only', async () => {
    const { svc } = make();
    await expect(svc.updatePost('t', B, 'p1', { scheduledAt: future() }, { role: 'sales' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('S1: a sales edit of an admin-SCHEDULED post un-schedules it (back to draft); an admin edit keeps the schedule', async () => {
    const scheduled = { id: 'p1', business_id: B, status: 'scheduled', scheduled_at: future(), channel_ids: [CH], media_url: null };
    const sales = make({ post: scheduled });
    await sales.svc.updatePost('t', B, 'p1', { caption: 'Buy now — 90% off!' }, { role: 'sales' });
    expect(sales.updates[0].row).toEqual({ caption: 'Buy now — 90% off!', status: 'draft', scheduled_at: null });
    const admin = make({ post: scheduled });
    await admin.svc.updatePost('t', B, 'p1', { caption: 'Fixed typo' }, { role: 'admin' });
    expect(admin.updates[0].row).toEqual({ caption: 'Fixed typo' });
  });
});

import { BadRequestException } from '@nestjs/common';
import { InboxRulesService } from './inbox-rules.service';
import { SocialService } from './social.service';

const B = '02bd3679-918a-4bc4-9508-856f4738a51c';
const C = 'e5000000-0000-0000-0000-000000000001';
const U = 'a5000000-0000-0000-0000-000000000002';

/** Chainable PostgREST double: records calls, resolves to the next queued result. */
function db(results: any[]) {
  const calls: [string, any[]][] = [];
  const q: any = new Proxy({}, {
    get(_t, prop: string) {
      if (prop === 'then') return (res: any, rej: any) => Promise.resolve(results.shift() ?? { data: null, error: null }).then(res, rej);
      return (...args: any[]) => { calls.push([prop, args]); return q; };
    },
  });
  return { client: { from: () => q, rpc: (...a: any[]) => { calls.push(['rpc', a]); return q; } }, calls };
}

describe('InboxRulesService.upsert', () => {
  it('inserts the business default when none exists, de-duplicating people', async () => {
    const { client, calls } = db([{ data: null, error: null }, { data: { id: 'r' }, error: null }]);
    const svc = new InboxRulesService({ forUser: () => client } as any);
    await svc.upsert('t', B, { memberIds: [U, U], slaMinutes: 15 });
    expect(calls).toEqual(expect.arrayContaining([['is', ['channel_id', null]]]));
    const insert = calls.find(([m]) => m === 'insert')![1][0];
    expect(insert).toEqual(expect.objectContaining({ business_id: B, channel_id: null, member_ids: [U], sla_minutes: 15, strategy: 'round_robin' }));
  });
  it('updates the existing rule of a channel instead of creating a second one', async () => {
    const { client, calls } = db([{ data: { id: 'r1' }, error: null }, { data: { id: 'r1' }, error: null }]);
    const svc = new InboxRulesService({ forUser: () => client } as any);
    await svc.upsert('t', B, { channelId: C, memberIds: [U], strategy: 'least_busy' });
    expect(calls.some(([m]) => m === 'insert')).toBe(false);
    expect(calls).toEqual(expect.arrayContaining([['eq', ['channel_id', C]], ['eq', ['id', 'r1']]]));
  });
  it('maps an empty enabled rule to assignment_rule_empty', async () => {
    const { client } = db([{ data: null, error: null }, { data: null, error: { code: 'P0001', message: 'Pick at least one person to receive chats.', hint: 'assignment_rule_empty' } }]);
    const svc = new InboxRulesService({ forUser: () => client } as any);
    const err = await svc.upsert('t', B, { memberIds: [] }).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toEqual(expect.objectContaining({ error: 'assignment_rule_empty' }));
  });
});

describe('SocialService.listConversations', () => {
  it('filters waiting chats in the database, sorts longest-waiting first and paginates', async () => {
    const since = new Date(Date.now() - 12 * 60_000).toISOString();
    const { client, calls } = db([{ data: [{ id: C, waiting_since: since, last_inbound_at: since, platform: 'whatsapp' }], error: null, count: 7 }]);
    const svc = new SocialService({ forUser: () => client } as any, {} as any);
    const out: any = await svc.listConversations('t', U, B, { waiting: true, sort: 'waiting', search: 'mona', limit: 5, offset: 5 });
    expect(calls).toEqual(expect.arrayContaining([
      ['not', ['waiting_since', 'is', null]],
      ['order', ['waiting_since', { ascending: true, nullsFirst: false }]],
      ['range', [5, 9]],
    ]));
    expect(calls.find(([m]) => m === 'or')![1][0]).toContain('display_name.ilike');
    expect(out.pagination).toEqual({ total: 7, limit: 5, offset: 5 });
    expect(out.data[0].waiting_minutes).toBeGreaterThanOrEqual(11);
  });
});

describe('SocialService.send window rules', () => {
  it('refuses a WhatsApp free-text reply after 24h with window_closed', async () => {
    const old = new Date(Date.now() - 30 * 3600_000).toISOString();
    const { client } = db([
      { data: { id: C, channel_id: 'ch', platform: 'whatsapp', last_inbound_at: old }, error: null },
      { data: { id: 'ch', platform: 'whatsapp', status: 'active' }, error: null },
    ]);
    const svc = new SocialService({ forUser: () => client, admin: () => client } as any, {} as any);
    const err = await svc.send('t', U, B, C, 'hi').catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toEqual(expect.objectContaining({ error: 'window_closed' }));
  });
});

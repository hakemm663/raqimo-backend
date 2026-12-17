import { SocialService } from './social.service';

const B = '02bd3679-918a-4bc4-9508-856f4738a51c';
const PAGE = '1440996392439533';
const PSID = '900100200';

/** Chainable PostgREST double: records calls, resolves to the next queued result. */
function db(results: any[]) {
  const calls: [string, any[]][] = [];
  const q: any = new Proxy({}, {
    get(_t, prop: string) {
      if (prop === 'then') return (res: any, rej: any) => Promise.resolve(results.shift() ?? { data: null, error: null }).then(res, rej);
      return (...args: any[]) => { calls.push([prop, args]); return q; };
    },
  });
  return { client: { from: () => q }, calls };
}

const ch = { id: 'ch1', business_id: B, platform: 'messenger', external_id: PAGE, page_id: PAGE, name: 'Raqimo', ai_mode: 'suggest' };
const thread = {
  participants: { data: [{ id: PAGE, name: 'Raqimo' }, { id: PSID, name: 'Ahmed Tarek' }] },
  messages: { data: [ // Graph returns newest first
    { id: 'm3', message: 'Still there?', from: { id: PSID }, created_time: '2026-12-17T10:02:00+0000' },
    { id: 'm2', message: 'Yes, 120 EGP', from: { id: PAGE }, created_time: '2026-12-17T10:01:00+0000' },
    { id: 'm1', message: 'Price?', from: { id: PSID }, created_time: '2026-12-17T10:00:00+0000' },
  ] },
};

describe('SocialService history import', () => {
  it('stores only new messages with the right direction and marks the trailing customer message unread', async () => {
    const conv = { id: 'cv1', unread_count: 0, last_message_at: null, display_name: null };
    const { client, calls } = db([{ data: conv }, { data: [{ external_id: 'm1' }] }, { error: null }, { error: null }]);
    const svc = new SocialService({ admin: () => client } as any, {} as any);
    const added = await (svc as any).importThread(ch, thread);

    expect(added).toBe(2);
    const rows = calls.find(([m]) => m === 'insert')![1][0];
    expect(rows.map((r: any) => [r.external_id, r.direction, r.author])).toEqual([['m2', 'out', 'agent'], ['m3', 'in', 'customer']]);
    const upd = calls.find(([m]) => m === 'update')![1][0];
    expect(upd).toEqual(expect.objectContaining({
      last_message_preview: 'Still there?', unread_count: 1, display_name: 'Ahmed Tarek',
      last_inbound_at: '2026-12-17T10:02:00.000Z', last_message_at: '2026-12-17T10:02:00.000Z',
    }));
  });

  it('skips a thread without a customer participant', async () => {
    const svc = new SocialService({ admin: () => db([]).client } as any, {} as any);
    expect(await (svc as any).importThread(ch, { participants: { data: [{ id: PAGE }] }, messages: thread.messages })).toBe(-1);
  });
});

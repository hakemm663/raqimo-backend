jest.mock('../../config/env', () => ({
  loadEnv: () => ({
    META_APP_ID: '111', META_APP_SECRET: 'app-secret', META_VERIFY_TOKEN: 'v',
    SOCIAL_TOKEN_KEY: 'a'.repeat(64), API_PUBLIC_URL: 'https://api.test', META_GRAPH_VERSION: 'v26.0',
    AI_AGENT_URL: 'http://agent.test', AI_AGENT_KEY: 'k'.repeat(32),
  }),
}));

import { createHmac } from 'node:crypto';
import { settleBackground } from '../../common/background';
import { encryptToken } from './meta';
import { MetaWebhookController } from './meta-webhook.controller';
import { SocialService } from './social.service';

/**
 * Social AI auto-reply: Meta webhook → stored message → 200 → (background) agent /v1/reply → send or draft.
 * Payloads below are recorded shapes of real Meta deliveries (ids and numbers replaced).
 */
const B = '7031393b-e9f7-4512-9d3e-35ba4f8f9cd9';
const NOW = Math.floor(Date.now() / 1000);

/** WhatsApp Cloud API `messages` webhook, Egyptian Arabic text. */
const WA_PAYLOAD = {
  object: 'whatsapp_business_account',
  entry: [{ id: 'WABA_1', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp',
    metadata: { display_phone_number: '15550001111', phone_number_id: 'PN_1' },
    contacts: [{ profile: { name: 'Salma' }, wa_id: '201001234567' }],
    messages: [{ from: '201001234567', id: 'wamid.HBgMMjAxMDAxMjM0NTY3FQIAEhgg', timestamp: String(NOW), type: 'text', text: { body: 'عامل ايه؟ بكام الوجبة العائلية؟' } }],
  } }] }],
};

/** Messenger Platform `messages` webhook, English text. */
const FB_PAYLOAD = {
  object: 'page',
  entry: [{ id: 'PAGE_1', time: NOW * 1000, messaging: [{
    sender: { id: 'PSID_9' }, recipient: { id: 'PAGE_1' }, timestamp: NOW * 1000,
    message: { mid: 'm_AbC123', text: 'Hi, how much is the family meal?' },
  }] }],
};

type Op = { table: string; method: string; args: any[]; filters: [string, any][] };
type Chat = { ai_mode: 'off' | 'suggest' | 'auto'; ai_paused?: boolean; platform?: 'whatsapp' | 'messenger'; history: { direction: 'in' | 'out'; body: string }[] };

/** Service-role double: answers each query from the table and method, records every write. */
function adminDouble(chat: Chat) {
  const platform = chat.platform ?? 'whatsapp';
  const ch = { id: 'ch-1', business_id: B, platform, external_id: platform === 'whatsapp' ? 'PN_1' : 'PAGE_1', page_id: null, waba_id: null, name: 'QA', status: 'active', ai_mode: chat.ai_mode, ai_instructions: null };
  const conv = { id: 'conv-1', business_id: B, channel_id: 'ch-1', external_user_id: platform === 'whatsapp' ? '201001234567' : 'PSID_9', display_name: 'Salma', unread_count: 1, ai_paused: !!chat.ai_paused, last_inbound_at: new Date().toISOString(), customer_id: null, assigned_user_id: null, ai_summary: null };
  const ops: Op[] = [];
  const answer = (o: Op) => {
    if (o.method !== 'select') return { data: o.table === 'social_messages' && o.method === 'insert' ? { id: 'msg-new' } : null, error: null };
    switch (o.table) {
      case 'social_channels': return { data: ch };
      case 'social_conversations': return { data: conv };
      case 'social_channel_secrets': return { data: { access_token_enc: encryptToken('wa-token') } };
      case 'businesses': return { data: { name: 'Nile Foods', default_currency: 'EGP' } };
      case 'products': return { data: [{ name: 'Family meal', unit_price: 450, is_active: true }] };
      case 'social_messages': return { data: [...chat.history].reverse().map((m) => ({ ...m, status: m.direction === 'in' ? 'received' : 'sent' })) };
      default: return { data: null, error: null };
    }
  };
  const client = {
    from(table: string) {
      const o: Op = { table, method: 'select', args: [], filters: [] };
      let recorded = false;
      const q: any = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') return (res: any, rej: any) => Promise.resolve(answer(o)).then(res, rej);
          return (...args: any[]) => {
            if (['insert', 'update', 'upsert', 'delete'].includes(prop)) { o.method = prop; o.args = args; }
            else if (prop === 'eq') o.filters.push([args[0], args[1]]);
            if (!recorded) { ops.push(o); recorded = true; }
            return q;
          };
        },
      });
      return q;
    },
    rpc: () => Promise.resolve({ data: null, error: null }),
  };
  const writes = (table: string, method: string) => ops.filter((o) => o.table === table && o.method === method).map((o) => o.args[0]);
  return { client, writes };
}

type AgentReply = { status: number; body: any } | 'network' | Promise<{ status: number; body: any }>;
/** Routes fetch: the AI agent (queued replies) and the Graph API (sends). */
function mockFetch(agentReplies: AgentReply[]) {
  const agentCalls: any[] = [];
  const graphCalls: { path: string; body: any }[] = [];
  (global as any).fetch = jest.fn(async (url: any, init: any) => {
    const u = new URL(String(url));
    const json = (status: number, body: any) => ({ ok: status < 400, status, json: async () => body });
    if (u.host === 'agent.test') {
      agentCalls.push({ path: u.pathname, headers: init.headers, body: JSON.parse(init.body) });
      const r = agentReplies.shift() ?? { status: 500, body: {} };
      if (r === 'network') throw new TypeError('fetch failed');
      const v = await r;
      return json(v.status, v.body);
    }
    graphCalls.push({ path: u.pathname, body: init?.body ? JSON.parse(init.body) : null });
    return json(200, u.pathname.endsWith('/messages') ? { messages: [{ id: 'wamid.OUT' }], message_id: 'm_OUT' } : {});
  });
  return { agentCalls, graphCalls };
}

const confident = (reply: string, extra: Record<string, unknown> = {}) => ({ status: 200, body: {
  reply, intent: 'price', handoff: false, handoff_reason: null, confidence: 0.9, lead: { name: null, interest: 'Family meal', budget: null, phone: null },
  usage: { model: 'openai/gpt-oss-20b', input_tokens: 900, output_tokens: 60 }, language: 'ar', ...extra } });
const notifications = () => ({ ownerOf: jest.fn(async () => 'owner-1'), sendToUser: jest.fn(async () => undefined) });
const service = (chat: Chat) => {
  const db = adminDouble(chat);
  const n = notifications();
  return { svc: new SocialService({ admin: () => db.client } as any, n as any), n, ...db };
};
const AR_CHAT: Chat = { ai_mode: 'auto', history: [{ direction: 'in', body: 'عامل ايه؟ بكام الوجبة العائلية؟' }] };

afterEach(async () => { await settleBackground(); });

describe('Meta webhook → AI auto-reply', () => {
  it('answers Meta before the AI finishes, then the AI reply is sent in the background', async () => {
    let release!: (v: { status: number; body: any }) => void;
    const slow = new Promise<{ status: number; body: any }>((r) => { release = r; });
    const { agentCalls, graphCalls } = mockFetch([slow]);
    const { svc, writes } = service(AR_CHAT);
    const raw = Buffer.from(JSON.stringify(WA_PAYLOAD));
    const sig = 'sha256=' + createHmac('sha256', 'app-secret').update(raw).digest('hex');
    const ctl = new MetaWebhookController(svc, {} as any);

    const res = await ctl.receive({ rawBody: raw } as any, sig, WA_PAYLOAD);
    expect(res).toMatchObject({ inbound: 1 });           // Meta gets its 200 now…
    expect(writes('social_messages', 'insert')[0]).toMatchObject({ direction: 'in', body: 'عامل ايه؟ بكام الوجبة العائلية؟' });
    await new Promise((r) => setImmediate(r));
    expect(agentCalls).toHaveLength(1);                   // …while the agent is still thinking
    expect(graphCalls.filter((g) => g.path.endsWith('/messages'))).toHaveLength(0);

    release(confident('الوجبة العائلية بـ 450 جنيه. تحب نوصلها فين؟'));
    await settleBackground();
    const send = graphCalls.find((g) => g.path === '/v26.0/PN_1/messages');
    expect(send?.body).toMatchObject({ messaging_product: 'whatsapp', to: '201001234567', type: 'text', text: { body: 'الوجبة العائلية بـ 450 جنيه. تحب نوصلها فين؟' } });
    expect(writes('social_messages', 'insert')).toContainEqual(expect.objectContaining({ author: 'ai', status: 'sent', external_id: 'wamid.OUT' }));
  });

  it('sends the agent a lean, language-pinned request with the time it has left', async () => {
    const { agentCalls } = mockFetch([confident('أهلاً!')]);
    const { svc } = service(AR_CHAT);
    await svc.ingest(WA_PAYLOAD);
    await settleBackground();
    const { path, headers, body } = agentCalls[0];
    expect(path).toBe('/v1/reply');
    expect(headers['x-agent-key']).toBe('k'.repeat(32));
    expect(body).toMatchObject({ channel: 'whatsapp', language: 'ar', business: { name: 'Nile Foods', currency: 'EGP' }, catalog: [{ name: 'Family meal', price: 450 }] });
    expect(body.deadline_s).toBeGreaterThanOrEqual(5);
    expect(body.deadline_s).toBeLessThanOrEqual(23);
  });

  it('pins English for an English Messenger message', async () => {
    const { agentCalls, graphCalls } = mockFetch([confident('The family meal is 450 EGP. Where should we deliver?', { language: 'en' })]);
    const { svc } = service({ ai_mode: 'auto', platform: 'messenger', history: [{ direction: 'in', body: 'Hi, how much is the family meal?' }] });
    await svc.ingest(FB_PAYLOAD);
    await settleBackground();
    expect(agentCalls[0].body.language).toBe('en');
    // AI replies go out as a standard RESPONSE — never with the HUMAN_AGENT tag, which is for people only.
    expect(graphCalls.find((g) => g.path.endsWith('/messages'))?.body).toMatchObject({ recipient: { id: 'PSID_9' }, messaging_type: 'RESPONSE' });
  });

  it('suggest mode leaves a draft and sends nothing', async () => {
    const { graphCalls } = mockFetch([confident('الوجبة بـ 450 جنيه.')]);
    const { svc, writes } = service({ ...AR_CHAT, ai_mode: 'suggest' });
    await svc.ingest(WA_PAYLOAD);
    await settleBackground();
    expect(graphCalls.filter((g) => g.path.endsWith('/messages'))).toHaveLength(0);
    expect(writes('social_messages', 'insert')).toContainEqual(expect.objectContaining({ author: 'ai', status: 'pending_approval', body: 'الوجبة بـ 450 جنيه.' }));
  });

  it('a handoff is drafted, pauses the AI for the chat and tells the team', async () => {
    const { graphCalls } = mockFetch([confident('حد من الفريق هيكلمك.', { handoff: true, handoff_reason: 'asked for a human', confidence: 0.9 })]);
    const { svc, writes, n } = service(AR_CHAT);
    await svc.ingest(WA_PAYLOAD);
    await settleBackground();
    expect(graphCalls.filter((g) => g.path.endsWith('/messages'))).toHaveLength(0);
    expect(writes('social_conversations', 'update')).toContainEqual(expect.objectContaining({ ai_paused: true }));
    // Routed by the webhook port (owner decision 4); the owner always hears about it.
    expect(n.sendToUser).toHaveBeenCalledWith('owner-1', expect.objectContaining({ titleEn: 'AI handed a chat to your team' }), expect.objectContaining({ type: 'conversation_assigned', kind: 'ai_handoff' }), B);
  });

  it('AI busy (provider limit): one call, no stacked retries, an Arabic holding draft with the reason, team notified', async () => {
    const { agentCalls, graphCalls } = mockFetch([{ status: 503, body: { detail: 'ai_rate_limited' } }, confident('should not be asked')]);
    const { svc, writes, n } = service(AR_CHAT);
    await svc.ingest(WA_PAYLOAD);
    await settleBackground();
    expect(agentCalls).toHaveLength(1);
    expect(graphCalls.filter((g) => g.path.endsWith('/messages'))).toHaveLength(0);
    const draft = writes('social_messages', 'insert').find((m) => m.author === 'ai');
    expect(draft).toMatchObject({ status: 'pending_approval', body: expect.stringContaining('فريقنا') });
    expect(draft.error).toMatch(/AI was busy/);
    expect(writes('social_conversations', 'update')).toContainEqual(expect.objectContaining({ ai_summary: expect.objectContaining({ error: 'ai_busy' }) }));
    expect(n.sendToUser).toHaveBeenCalledWith('owner-1', expect.objectContaining({ titleEn: "Raqimo AI couldn't answer a chat" }), expect.anything(), B);
  });

  it('agent unreachable: retried once, then an English holding draft for an English chat', async () => {
    const { agentCalls } = mockFetch(['network', 'network']);
    const { svc, writes } = service({ ai_mode: 'auto', platform: 'messenger', history: [{ direction: 'in', body: 'Hi, how much is the family meal?' }] });
    await svc.ingest(FB_PAYLOAD);
    await settleBackground();
    expect(agentCalls).toHaveLength(2);
    expect(writes('social_messages', 'insert').find((m) => m.author === 'ai')).toMatchObject({
      status: 'pending_approval', body: 'Thanks for your message! A member of our team will reply shortly.', error: expect.stringMatching(/unavailable/) });
  });

  it.each([
    ['AI off for the channel', { ai_mode: 'off' as const }],
    ['AI paused for this chat', { ai_mode: 'auto' as const, ai_paused: true }],
  ])('%s: no agent call', async (_name, over) => {
    const { agentCalls } = mockFetch([confident('x')]);
    const { svc } = service({ ...AR_CHAT, ...over });
    await svc.ingest(WA_PAYLOAD);
    await settleBackground();
    expect(agentCalls).toHaveLength(0);
  });

  it('"Suggest reply" button reports AI busy as 503 instead of "no customer message"', async () => {
    mockFetch([{ status: 503, body: { detail: 'ai_rate_limited' } }]);
    const { svc } = service(AR_CHAT);
    jest.spyOn(svc as any, 'loadForAgent').mockResolvedValue({ channel_id: 'ch-1' });
    jest.spyOn(svc as any, 'channel').mockResolvedValue({ id: 'ch-1', business_id: B, platform: 'whatsapp', external_id: 'PN_1', ai_mode: 'suggest' });
    await expect(svc.draftNow('jwt', B, 'conv-1')).rejects.toMatchObject({ status: 503, response: expect.objectContaining({ error: 'ai_busy' }) });
  });
});

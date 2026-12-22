jest.mock('../../config/env', () => ({
  loadEnv: () => ({
    META_APP_ID: '111', META_APP_SECRET: 'app-secret', META_VERIFY_TOKEN: 'v',
    SOCIAL_TOKEN_KEY: 'a'.repeat(64), API_PUBLIC_URL: 'https://api.test', META_GRAPH_VERSION: 'v26.0',
    AI_AGENT_URL: 'http://agent.test', AI_AGENT_KEY: 'k'.repeat(32),
  }),
}));

import { BadRequestException } from '@nestjs/common';
import { settleBackground } from '../../common/background';
import { SocialService } from './social.service';
import { SalesSimulatorService } from './sales-simulator';
import { AutomationService } from '../lifecycle/automation.service';

const B = '7031393b-e9f7-4512-9d3e-35ba4f8f9cd9';
const CUST = '9a9a9a9a-1111-4222-8333-444455556666';
type Op = { table: string; method: string; args: any[]; filters: [string, any][] };

/** Supabase double for both the service role (webhook) and a user JWT (simulator). */
function double(o: { profile?: boolean; prevQual?: any; channel?: any; conv?: any }) {
  const ops: Op[] = [];
  const answer = (op: Op) => {
    if (op.method === 'upsert' && op.table === 'lead_qualifications') return { data: { customer_id: CUST, ...op.args[0], updated_at: 'now' }, error: null };
    if (op.method !== 'select') return { data: op.table === 'social_messages' ? { id: 'm' } : null, error: null };
    switch (op.table) {
      case 'business_profiles': return { data: o.profile ? { about: 'Raqimo Teck sells Raqimo plans', ideal_customer: 'Egyptian SMBs', website_url: 'https://app.raqmio.com/en', qualifying_questions: [{ key: 'business_type', question: 'What business do you run?' }], sales_playbook: { pitch: 'Run your business in one app' } } : null, error: null };
      case 'businesses': return { data: { name: 'Raqimo Teck', default_currency: 'EGP', business_type: 'agency' }, error: null };
      case 'products': return { data: [{ name: 'Pro', unit_price: 1199, is_active: true }] };
      case 'lead_qualifications': return { data: o.prevQual ?? null, error: null };
      case 'customers': return { data: { id: CUST }, error: null };
      case 'social_channels': return { data: o.channel };
      case 'social_conversations': return { data: o.conv };
      case 'social_messages': return { data: [{ direction: 'in', body: 'How much is Pro? I run a pharmacy with 5 people', status: 'received' }] };
      default: return { data: null, error: null };
    }
  };
  const client: any = {
    from(table: string) {
      const op: Op = { table, method: 'select', args: [], filters: [] };
      ops.push(op);
      const q: any = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') return (res: any, rej: any) => Promise.resolve(answer(op)).then(res, rej);
          if (prop === 'single' || prop === 'maybeSingle') return () => Promise.resolve(answer(op));
          return (...args: any[]) => {
            if (['insert', 'update', 'upsert', 'delete'].includes(prop)) { op.method = prop; op.args = args; }
            else if (prop === 'eq') op.filters.push([args[0], args[1]]);
            return q;
          };
        },
      });
      return q;
    },
    rpc: jest.fn(async (fn: string) => (fn === 'search_business_knowledge'
      ? { data: [{ title: 'Pricing', source_url: 'https://app.raqmio.com/en', snippet: 'Pro 1,199 EGP / month' }], error: null }
      : { data: null, error: null })),
  };
  return { client, ops, writes: (t: string, m: string) => ops.filter((x) => x.table === t && x.method === m).map((x) => x.args[0]) };
}

function mockFetch(agentBody: any) {
  const agent: any[] = []; const other: string[] = [];
  (global as any).fetch = jest.fn(async (url: any, init: any) => {
    const u = new URL(String(url));
    if (u.host === 'agent.test') { agent.push({ path: u.pathname, body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => agentBody }; }
    other.push(String(url));
    return { ok: true, status: 200, json: async () => ({}) };
  });
  return { agent, other };
}

const salesReply = {
  reply: 'Pro is 1,199 EGP a month and covers stock + team. Do you want to start today?', intent: 'price', handoff: false, handoff_reason: null,
  confidence: 0.9, lead: { name: null, interest: 'Pro', budget: null, phone: null }, usage: { model: 'm', input_tokens: 1, output_tokens: 1 }, language: 'en',
  qualification: { answers: { business_type: 'pharmacy', team_size: 5, main_needs: ['stock', 'pos'], timeline: 'now', decision_maker: true }, fit: 'fit', fit_score: 70, stage: 'qualified', ready_to_buy: false, recommended_offer: 'Pro' },
  next_action: { type: 'ask_question', question_key: 'timeline' }, missing_questions: ['timeline'],
};

afterEach(async () => { await settleBackground(); });

describe('live auto-reply in sales mode', () => {
  const channel = { id: 'ch-1', business_id: B, platform: 'whatsapp', external_id: 'PN_1', page_id: null, waba_id: null, name: 'QA', status: 'active', ai_mode: 'suggest', ai_instructions: null };
  const conv = { id: 'conv-1', business_id: B, channel_id: 'ch-1', external_user_id: '201001234567', display_name: 'Mona', ai_paused: false, last_inbound_at: new Date().toISOString(), customer_id: CUST };

  it('sends the sales block and records the qualification on the lead (suggest mode: nothing sent)', async () => {
    const { agent, other } = mockFetch(salesReply);
    const d = double({ profile: true, channel, conv, prevQual: { answers: { city: 'Cairo' }, stage: 'qualifying' } });
    const automation = { onLeadQualified: jest.fn().mockResolvedValue(undefined) };
    const moduleRef = { get: (cls: any) => { if (cls === AutomationService) return automation; throw new Error('x'); } };
    const svc = new SocialService({ admin: () => d.client } as any, { sendToUser: jest.fn() } as any, moduleRef as any);
    await (svc as any).runAgent(channel, 'conv-1', 'suggest');

    expect(agent).toHaveLength(1);
    expect(agent[0].body.sales).toMatchObject({
      profile: { about: 'Raqimo Teck sells Raqimo plans', business_type: 'agency' },
      qualifying_questions: [{ key: 'business_type', question: 'What business do you run?' }],
      knowledge: [{ title: 'Pricing', snippet: 'Pro 1,199 EGP / month' }],
      qualification: { answers: { city: 'Cairo' } },
    });
    expect(d.client.rpc).toHaveBeenCalledWith('search_business_knowledge', expect.objectContaining({ p_business_id: B }));
    const up = d.writes('lead_qualifications', 'upsert')[0];
    // Server-scored (A1 rules via qualify()): type 20 + needs 25 + decision maker 15 + timeline now 15 = 75.
    expect(up).toMatchObject({ business_id: B, customer_id: CUST, conversation_id: 'conv-1', fit: 'fit', fit_score: 75, stage: 'qualified', source: 'ai' });
    expect(up.next_action).toEqual(expect.objectContaining({ type: expect.any(String) }));
    expect(Array.isArray(up.missing_questions)).toBe(true);
    expect(up.answers).toMatchObject({ city: 'Cairo', business_type: 'pharmacy', team_size: 5, main_needs: ['stock', 'pos'], timeline: 'now', decision_maker: true });
    expect(automation.onLeadQualified).toHaveBeenCalledWith(B, CUST, expect.objectContaining({ fit: 'fit', fitScore: 75, stage: 'qualified' }));
    expect(other).toEqual([]); // no Graph call: suggest mode only drafts
    expect(d.writes('social_messages', 'insert')[0]).toMatchObject({ author: 'ai', status: 'pending_approval' });
  });

  it('the model cannot declare a lead fit: fit / score / stage come from the answers only', async () => {
    mockFetch({ ...salesReply, qualification: { answers: { city: 'Cairo' }, fit: 'fit', fit_score: 100, stage: 'won', ready_to_buy: true } });
    const d = double({ profile: true, channel, conv });
    const automation = { onLeadQualified: jest.fn() };
    const svc = new SocialService({ admin: () => d.client } as any, { sendToUser: jest.fn() } as any, { get: () => automation } as any);
    await (svc as any).runAgent(channel, 'conv-1', 'suggest');
    const up = d.writes('lead_qualifications', 'upsert')[0];
    expect(up).toMatchObject({ fit: 'unknown', stage: 'qualifying' });
    expect(up.fit_score).toBeLessThan(60);
    expect(automation.onLeadQualified).not.toHaveBeenCalled();
  });

  it('a won lead keeps its stage', async () => {
    mockFetch(salesReply);
    const d = double({ profile: true, channel, conv, prevQual: { answers: {}, stage: 'won' } });
    const svc = new SocialService({ admin: () => d.client } as any, { sendToUser: jest.fn() } as any);
    await (svc as any).runAgent(channel, 'conv-1', 'suggest');
    expect(d.writes('lead_qualifications', 'upsert')[0].stage).toBe('won');
  });

  it('without a profile the request is exactly the old one (no sales key) and nothing is recorded', async () => {
    const { agent } = mockFetch({ ...salesReply, qualification: undefined });
    const d = double({ profile: false, channel, conv });
    const svc = new SocialService({ admin: () => d.client } as any, { sendToUser: jest.fn() } as any);
    await (svc as any).runAgent(channel, 'conv-1', 'suggest');
    expect(agent[0].body).not.toHaveProperty('sales');
    expect(d.writes('lead_qualifications', 'upsert')).toHaveLength(0);
  });
});

describe('POST /ai/simulate-lead', () => {
  const setup = () => {
    const d = double({ profile: true });
    const social = new SocialService({ admin: () => { throw new Error('simulator must not use the service role'); } } as any, { sendToUser: jest.fn() } as any);
    const deliver = jest.spyOn(social as any, 'deliver');
    const sim = new SalesSimulatorService({ forUser: () => d.client, admin: () => { throw new Error('no service role'); } } as any, social);
    return { d, sim, deliver };
  };

  it('dry run: calls only the agent /v1/reply, never deliver/Graph, persists nothing', async () => {
    const { agent, other } = mockFetch(salesReply);
    const { d, sim, deliver } = setup();
    const r = await sim.simulate('t', 'u', B, { message: 'How much is Pro?', history: [{ role: 'agent', content: 'Hi! How can I help?' }], channel: 'instagram' });
    expect(agent.map((a) => a.path)).toEqual(['/v1/reply']);
    expect(agent[0].body).toMatchObject({ channel: 'instagram', messages: [{ role: 'business', text: 'Hi! How can I help?' }, { role: 'customer', text: 'How much is Pro?' }], sales: { knowledge: [{ title: 'Pricing' }] } });
    expect(other).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
    expect(d.ops.filter((o) => o.method !== 'select')).toEqual([]);
    expect(r).toMatchObject({ dryRun: true, sent: false, applied: false, salesMode: true, reply: salesReply.reply,
      qualification: { fit: 'fit', fitScore: 75, stage: 'qualified' }, agentNextAction: { type: 'ask_question', question_key: 'timeline' } });
  });

  it('apply:true writes only that lead\'s qualification', async () => {
    mockFetch(salesReply);
    const { d, sim } = setup();
    const r = await sim.simulate('t', 'u', B, { message: 'I run a pharmacy', customerId: CUST, apply: true });
    expect(r.applied).toBe(true);
    const writes = d.ops.filter((o) => o.method !== 'select');
    expect(writes.map((w) => w.table)).toEqual(['lead_qualifications']);
    expect(writes[0].args[0]).toMatchObject({ business_id: B, customer_id: CUST, updated_by: 'u', fit: 'fit' });
  });

  it('Q3: a dry run carries the previous turn\'s answers to the agent and into the verdict', async () => {
    const { agent } = mockFetch({ ...salesReply, qualification: { answers: {}, ready_to_buy: false } });
    const r: any = await setup().sim.simulate('t', 'u', B, { message: 'send me the link', answers: { business_type: 'pharmacy', main_needs: ['stock'], timeline: 'now', decision_maker: true } });
    expect(agent[0].body.sales.qualification.answers).toMatchObject({ business_type: 'pharmacy', timeline: 'now' });
    expect(r.qualification).toMatchObject({ fit: 'fit', answers: expect.objectContaining({ business_type: 'pharmacy' }) });
  });

  it('apply without a lead is refused', async () => {
    mockFetch(salesReply);
    await expect(setup().sim.simulate('t', 'u', B, { message: 'x', apply: true })).rejects.toBeInstanceOf(BadRequestException);
  });
});

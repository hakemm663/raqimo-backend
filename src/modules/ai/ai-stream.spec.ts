import { EventEmitter } from 'node:events';
import { AiService } from './ai.service';
import { ConversationStore } from './conversation.store';
import { AiController } from './ai.controller';
import { AgentClient, AgentStreamError, parseSse, type AgentRun } from './agent.client';
import { askExtras, safeStep, type AskContext } from './ask-contract';
import * as meta from '../social/meta';

/**
 * /ai/ask v2 + /ai/ask/stream contract (docs/ai-agent-contract.md).
 * The agent's HTTP is mocked; these tests pin the event order, the response
 * shape, secret scrubbing and the user-safe error path.
 */

const TOKEN = 'header.payload.signature-of-the-person';
const BIZ = '02bd3679-918a-4bc4-9508-856f4738a51c';
const RUN_ID = '6f1c1f2e-1111-4a4a-8888-123456789abc';

const encoder = new TextEncoder();
async function* chunks(...parts: string[]) { for (const p of parts) yield encoder.encode(p); }
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** A thenable query-builder double: every chain ends in { data, error }. */
function fakeDb(inserted: any[]) {
  const chain: any = {
    insert: (row: any) => { inserted.push(row); return chain; },
    select: () => chain, eq: () => chain, gte: () => chain, order: () => chain, limit: () => chain,
    single: () => Promise.resolve({ data: { id: 'call-1' }, error: null }),
    maybeSingle: () => Promise.resolve({ data: null, error: null }),
    then: (ok: any) => Promise.resolve({ data: null, error: null }).then(ok),
  };
  return { from: () => chain, rpc: () => Promise.resolve({ data: 'pro' }) } as any;
}

const controllerFor = (ai: any) => new AiController(ai, ...(Array(7).fill({}) as [any, any, any, any, any, any, any]));

function makeService(agent: Partial<AgentClient>, inserted: any[] = []) {
  const db = fakeDb(inserted);
  const supabase = { forUser: () => db } as any;
  const actions = { isAgentAction: () => false } as any;
  const svc = new AiService(supabase, { ready: () => true, meter: jest.fn(), ...agent } as any, actions, new ConversationStore(supabase));
  return { svc, db };
}

function ctx(db: any, over: Partial<AskContext> = {}): AskContext {
  return {
    token: TOKEN, userId: 'u1', businessId: BIZ, db, period: { from: '2026-12-01', to: '2026-12-21' }, currency: 'EGP',
    allowed: ['record_expense'], conversationId: 'conv-1', question: 'What were my biggest expenses this month?', runId: RUN_ID,
    agentBody: { language: 'en' }, ...over,
  };
}

const step = (over: any = {}) => ({
  id: 's1', kind: 'read', tool: 'list_expenses', label: 'Reading your expenses', status: 'done',
  startedAt: '2026-12-21T10:00:00.000Z', durationMs: 420, input: { from: '2026-12-01' }, summary: '12 expenses found', ...over,
});

const doneRun = (over: Partial<AgentRun> = {}): AgentRun => ({
  answer: 'Rent was your biggest expense.', proposals: [], tools_used: ['list_expenses'],
  usage: { model: 'openai/gpt-oss-120b', input_tokens: 5000, output_tokens: 200, calls: 2, context_window: 131072 },
  run_id: RUN_ID, language: 'en', steps: [step(), { id: 's2', kind: 'answer', label: 'Writing the answer', status: 'done', startedAt: '2026-12-21T10:00:01.000Z', durationMs: 900 }],
  citations: [{ id: 'page:/app/expenses', tool: 'list_expenses', title: 'Expenses', href: '/app/expenses' }],
  reasoning: { text: 'Look at expenses.', durationMs: 300 }, suggestions: ['Compare with last month?'], ...over,
});

describe('parseSse', () => {
  it('reassembles frames split across chunks and skips keep-alive comments', async () => {
    const all = frame('run', { runId: 'r' }) + ': ping\n\n' + frame('answer', { delta: 'مرحبا' });
    const cut = all.indexOf('مرحبا') + 1; // split inside a multi-byte character
    const bytes = encoder.encode(all);
    const byteCut = encoder.encode(all.slice(0, cut)).length - 1;
    async function* split() { yield bytes.slice(0, byteCut); yield bytes.slice(byteCut); }
    const out = [];
    for await (const e of parseSse(split())) out.push(e);
    expect(out).toEqual([{ event: 'run', data: { runId: 'r' } }, { event: 'answer', data: { delta: 'مرحبا' } }]);
  });
});

describe('AgentClient.stream', () => {
  const realFetch = global.fetch;
  beforeEach(() => { jest.spyOn(meta, 'metaConfig').mockReturnValue({ agentUrl: 'http://agent.test', agentKey: 'k'.repeat(32) } as any); });
  afterEach(() => { global.fetch = realFetch; jest.restoreAllMocks(); });

  it('posts to /v1/agent/stream with the agent key and yields events until done', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, body: Object.assign(chunks(frame('run', { runId: RUN_ID }), frame('done', { answer: 'x' }), frame('step', {})), { cancel: jest.fn() }) });
    global.fetch = fetchMock as any;
    const client = new AgentClient({} as any);
    const events = [];
    for await (const e of client.stream({ question: 'q' }, { timeoutMs: 5000, requestId: 'req-12345678' })) events.push(e.event);
    expect(events).toEqual(['run', 'done']);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://agent.test/v1/agent/stream');
    expect(init.headers['x-agent-key']).toBe('k'.repeat(32));
    expect(init.headers['x-request-id']).toBe('req-12345678');
  });

  it('turns a non-2xx agent answer into ai_busy', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 502, body: null }) as any;
    const it = new AgentClient({} as any).stream({}, { timeoutMs: 5000 });
    await expect(it.next()).rejects.toMatchObject({ code: 'ai_busy' });
  });

  it('turns a stalled agent into ai_timeout instead of hanging', async () => {
    global.fetch = jest.fn((_u: string, init: any) => new Promise((_r, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    })) as any;
    const it = new AgentClient({} as any).stream({}, { timeoutMs: 50 });
    await expect(it.next()).rejects.toMatchObject({ code: 'ai_timeout' });
  });

  it('a stream that closes without done/error is an error, not a silent end', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, body: Object.assign(chunks(frame('run', {})), { cancel: jest.fn() }) }) as any;
    const it = new AgentClient({} as any).stream({}, { timeoutMs: 5000 });
    await it.next();
    await expect(it.next()).rejects.toBeInstanceOf(AgentStreamError);
  });
});

describe('AiService.streamAsk', () => {
  async function collect(svc: AiService, c: AskContext, requestId = 'req-abcdef12') {
    const sent: [string, any][] = [];
    await svc.streamAsk(c, (e, d) => sent.push([e, d]), { requestId });
    return sent;
  }

  it('forwards the trace in order, then prepared proposals, then done with the full v2 body', async () => {
    const inserted: any[] = [];
    const agentEvents = [
      { event: 'run', data: { runId: 'agent-side', language: 'en' } },
      { event: 'step', data: step({ status: 'running', durationMs: 0, summary: undefined, input: { from: '2026-12-01', token: TOKEN, q: `x ${BIZ}` } }) },
      { event: 'reasoning', data: { text: 'Look at expenses.' } },
      { event: 'step', data: step() },
      { event: 'proposal', data: { tool: 'record_expense', arguments: {} } },
      { event: 'answer', data: { delta: 'Rent was your biggest expense.' } },
      { event: 'done', data: doneRun({ proposals: [{ tool: 'record_expense', arguments: { amount: 50, category: 'Fuel' } }] }) },
    ];
    const { svc, db } = makeService({ stream: async function* () { yield* agentEvents; } as any }, inserted);
    const sent = await collect(svc, ctx(db));

    expect(sent.map(([e]) => e)).toEqual(['run', 'step', 'reasoning', 'step', 'answer', 'proposal', 'done']);
    expect(sent[0][1]).toEqual({ runId: RUN_ID, language: 'en' }); // the backend's run id, not the agent's
    expect(sent[1][1].input).toEqual({ from: '2026-12-01', q: '[hidden]' }); // token key dropped, business id hidden
    const proposal = sent[5][1];
    expect(proposal).toMatchObject({ id: 'call-1', tool: 'record_expense' });
    expect(inserted.some((r) => r.tool_name === 'record_expense' && r.status === 'pending')).toBe(true);
    const done = sent[6][1];
    expect(done).toMatchObject({
      type: 'proposal', requiresConfirmation: true, conversationId: 'conv-1', sources: ['list_expenses'],
      runId: RUN_ID, language: 'en', suggestions: ['Compare with last month?'],
      reasoning: { text: 'Look at expenses.', durationMs: 300 },
      citations: [{ id: 'page:/app/expenses', tool: 'list_expenses', title: 'Expenses', href: '/app/expenses' }],
      usage: { inputTokens: 5000, outputTokens: 200, totalTokens: 5200, contextWindow: 131072, model: 'openai/gpt-oss-120b' },
    });
    expect(done.steps).toHaveLength(2);
    expect(JSON.stringify(sent)).not.toContain(TOKEN);
  });

  it('turns an agent failure into one user-safe error event with the request id', async () => {
    const { svc, db } = makeService({ stream: async function* () { yield { event: 'run', data: {} }; throw new AgentStreamError('ai_timeout', 'internal detail'); } as any });
    const sent = await collect(svc, ctx(db));
    expect(sent.map(([e]) => e)).toEqual(['run', 'error']);
    expect(sent[1][1]).toEqual({ code: 'ai_timeout', message: 'Raqimo AI took too long to answer. Try again in a moment.', requestId: 'req-abcdef12' });
  });

  it('answers errors in Arabic for an Arabic question and never leaks an unexpected exception', async () => {
    const { svc, db } = makeService({ stream: async function* () { throw new Error('ECONNRESET at /srv/secret.ts:42'); } as any });
    const sent = await collect(svc, ctx(db, { question: 'إيه أكبر مصروفاتي؟', agentBody: { language: 'ar' } }));
    expect(sent).toEqual([['error', { code: 'internal_error', message: 'حدث خطأ من جهتنا. حاول مرة أخرى بعد قليل.', requestId: 'req-abcdef12' }]]);
  });

  it('maps an agent error event to a known code', async () => {
    const { svc, db } = makeService({ stream: async function* () { yield { event: 'error', data: { code: 'weird_internal', message: 'x' } }; } as any });
    const sent = await collect(svc, ctx(db));
    expect(sent[0][1].code).toBe('ai_busy');
  });
});

describe('AiService.ask (non-stream v2)', () => {
  it('keeps v1 fields and adds the v2 trace; bounds the agent call', async () => {
    const run = jest.fn().mockResolvedValue(doneRun());
    const { svc, db } = makeService({ run } as any);
    jest.spyOn(svc, 'beginAsk').mockResolvedValue(ctx(db, { agentBody: { question: 'q', language: 'en', run_id: RUN_ID } }));
    const body: any = await svc.ask(TOKEN, 'u1', BIZ, { question: 'What were my biggest expenses this month?' } as any, 'req-1');
    expect(body).toMatchObject({ type: 'answer', answer: 'Rent was your biggest expense.', conversationId: 'conv-1', sources: ['list_expenses'], runId: RUN_ID, language: 'en' });
    expect(Object.keys(body).sort()).toEqual(['answer', 'citations', 'conversationId', 'language', 'period', 'reasoning', 'runId', 'sources', 'steps', 'suggestions', 'type', 'usage']);
    const [agentBody, timeoutMs, requestId] = run.mock.calls[0];
    expect(agentBody.deadline_s).toBe(24);
    expect(timeoutMs).toBe(30_000);
    expect(requestId).toBe('req-1');
  });

  it('an older agent without a trace still gives the v2 keys, empty', () => {
    const v2 = askExtras(ctx({}), { answer: 'a', proposals: [], tools_used: [], usage: { model: 'm', input_tokens: 1, output_tokens: 2 } }, 'en');
    expect(v2).toEqual({ runId: RUN_ID, language: 'en', steps: [], citations: [], reasoning: null, suggestions: [],
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3, contextWindow: 0, model: 'm' } });
  });

  it('safeStep whitelists contract fields', () => {
    const s = safeStep({ ...step(), rows: [{ secret: 1 }], status: 'weird', error: { code: 'not_allowed', message: 'No', stack: 'at x' } }, { token: TOKEN, businessId: BIZ });
    expect(Object.keys(s).sort()).toEqual(['durationMs', 'error', 'id', 'input', 'kind', 'label', 'startedAt', 'status', 'summary', 'tool']);
    expect(s.status).toBe('done');
    expect(s.error).toEqual({ code: 'not_allowed', message: 'No' });
  });
});

describe('AiController.askStream', () => {
  function fakeRes() {
    const res: any = new EventEmitter();
    Object.assign(res, {
      headers: {} as Record<string, string>, body: '', writableEnded: false, statusCode: 0,
      status(c: number) { res.statusCode = c; return res; },
      setHeader(k: string, v: string) { res.headers[k.toLowerCase()] = v; },
      flushHeaders: jest.fn(),
      write(s: string) { res.body += s; return true; },
      end() { res.writableEnded = true; },
    });
    return res;
  }

  it('writes SSE headers, streams the events and ends the response', async () => {
    const ai = {
      beginAsk: jest.fn().mockResolvedValue({}),
      streamAsk: jest.fn(async (_c, send) => { send('run', { runId: RUN_ID, language: 'en' }); send('done', { type: 'answer' }); }),
    } as any;
    const ctrl = controllerFor(ai);
    const res = fakeRes();
    await ctrl.askStream({ accessToken: TOKEN, id: 'u1' } as any, BIZ, { question: 'hi there' } as any, { requestId: 'req-xyz12345' } as any, res);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(res.headers['cache-control']).toBe('no-cache, no-transform');
    expect(res.headers['x-accel-buffering']).toBe('no');
    expect(res.flushHeaders).toHaveBeenCalled();
    expect(res.body).toBe(`event: run\ndata: {"runId":"${RUN_ID}","language":"en"}\n\nevent: done\ndata: {"type":"answer"}\n\n`);
    expect(res.writableEnded).toBe(true);
    expect(ai.streamAsk.mock.calls[0][2].requestId).toBe('req-xyz12345');
  });

  it('lets a pre-stream failure (daily limit) surface as a normal HTTP error', async () => {
    const err = Object.assign(new Error('limit'), { status: 429 });
    const ai = { beginAsk: jest.fn().mockRejectedValue(err), streamAsk: jest.fn() } as any;
    const res = fakeRes();
    await expect(controllerFor(ai).askStream({ accessToken: TOKEN, id: 'u1' } as any, BIZ, {} as any, {} as any, res)).rejects.toBe(err);
    expect(res.statusCode).toBe(0);
    expect(ai.streamAsk).not.toHaveBeenCalled();
  });

  it('aborts the agent call when the person closes the chat', async () => {
    let signal: AbortSignal | undefined;
    const res = fakeRes();
    const ai = {
      beginAsk: jest.fn().mockResolvedValue({}),
      streamAsk: jest.fn(async (_c, _s, o) => { signal = o.signal; res.emit('close'); }),
    } as any;
    await controllerFor(ai).askStream({ accessToken: TOKEN, id: 'u1' } as any, BIZ, {} as any, {} as any, res);
    expect(signal?.aborted).toBe(true);
  });
});

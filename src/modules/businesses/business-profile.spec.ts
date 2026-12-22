import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { BusinessProfileService } from './business-profile.service';
import { KnowledgeSearchDto, LearnWebsiteDto, UpdateBusinessProfileDto } from './profile.dto';
import { loadSalesContext, readModelQualification } from './sales-context';
import { settleBackground } from '../../common/background';

const B = '7031393b-e9f7-4512-9d3e-35ba4f8f9cd9';
type Op = { table: string; method: string; args: any[]; filters: [string, string, any][] };

/** Chainable PostgREST double: records every call; `answer(op)` decides the result. */
function db(answer: (o: Op) => any) {
  const ops: Op[] = [];
  const client: any = {
    from(table: string) {
      const o: Op = { table, method: 'select', args: [], filters: [] };
      ops.push(o);
      const q: any = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') return (res: any, rej: any) => Promise.resolve(answer(o)).then(res, rej);
          if (prop === 'single' || prop === 'maybeSingle') return () => Promise.resolve(answer(o));
          return (...args: any[]) => {
            if (['insert', 'update', 'upsert', 'delete'].includes(prop)) { o.method = prop; o.args = args; }
            else if (['eq', 'neq', 'in'].includes(prop)) o.filters.push([prop, args[0], args[1]]);
            else if (prop === 'not') o.filters.push([prop, args[0], `${args[1]} ${args[2]}`]);
            return q;
          };
        },
      });
      return q;
    },
    rpc: jest.fn((fn: string, args: any) => Promise.resolve(answer({ table: `rpc:${fn}`, method: 'rpc', args: [args], filters: [] }))),
  };
  return { client, ops };
}

function make(answer: (o: Op) => any) {
  const d = db(answer);
  const audit = { record: jest.fn() };
  const svc = new BusinessProfileService({ forUser: () => d.client } as any, audit as any);
  return { svc, ops: d.ops, client: d.client, audit };
}

const validate = <T extends object>(cls: new () => T, body: unknown) => {
  const dto = plainToInstance(cls, body);
  return { dto, errors: validateSync(dto as object, { whitelist: true, forbidNonWhitelisted: true }) };
};

describe('profile DTOs (strict whitelist)', () => {
  it('turns plain-string questions into {key, question}', () => {
    const { dto, errors } = validate(UpdateBusinessProfileDto, { qualifyingQuestions: ['What type of business?', 'How big is your team?'] });
    expect(errors).toEqual([]);
    expect(dto.qualifyingQuestions!.map((q) => [q.key, q.question])).toEqual([['q1', 'What type of business?'], ['q2', 'How big is your team?']]);
  });
  it('accepts object questions and rejects unknown nested fields', () => {
    expect(validate(UpdateBusinessProfileDto, { qualifyingQuestions: [{ key: 'team_size', question: 'How many people?', required: true }] }).errors).toEqual([]);
    expect(validate(UpdateBusinessProfileDto, { qualifyingQuestions: [{ key: 'team_size', question: 'How many?', hack: 1 }] }).errors.length).toBeGreaterThan(0);
    expect(validate(UpdateBusinessProfileDto, { qualifyingQuestions: [{ key: 'Bad Key', question: 'How many?' }] }).errors.length).toBeGreaterThan(0);
  });
  it('rejects unknown top-level fields, http websites, bad autonomy, huge playbooks', () => {
    expect(validate(UpdateBusinessProfileDto, { businessId: B }).errors.length).toBeGreaterThan(0);
    expect(validate(UpdateBusinessProfileDto, { websiteUrl: 'http://example.com' }).errors.length).toBeGreaterThan(0);
    expect(validate(UpdateBusinessProfileDto, { aiAutonomy: 'yolo' }).errors.length).toBeGreaterThan(0);
    expect(validate(UpdateBusinessProfileDto, { salesPlaybook: { x: 'a'.repeat(40_000) } }).errors.length).toBeGreaterThan(0);
    expect(validate(UpdateBusinessProfileDto, { salesPlaybook: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } } }).errors.length).toBeGreaterThan(0);
    expect(validate(UpdateBusinessProfileDto, { websiteUrl: 'https://app.raqmio.com/en', aiAutonomy: 'approve', salesPlaybook: { pitch: 'x' } }).errors).toEqual([]);
  });
  it('learn requires https; search requires 2+ chars', () => {
    expect(validate(LearnWebsiteDto, { url: 'http://x.com' }).errors.length).toBeGreaterThan(0);
    expect(validate(LearnWebsiteDto, {}).errors).toEqual([]);
    expect(validate(KnowledgeSearchDto, { q: 'a' }).errors.length).toBeGreaterThan(0);
  });
});

describe('BusinessProfileService', () => {
  afterEach(() => settleBackground());

  it('get maps snake → camel and reports availability', async () => {
    const { svc } = make(() => ({ data: { website_url: 'https://a.example', about: 'We sell', qualifying_questions: ['Q?'], ai_autonomy: 'suggest', knowledge_status: 'ready', knowledge_pages: 4 }, error: null }));
    const p = await svc.get('t', B);
    expect(p).toMatchObject({ websiteUrl: 'https://a.example', about: 'We sell', aiAutonomy: 'suggest', knowledgeStatus: 'ready', knowledgePages: 4, available: true });
    expect(p.qualifyingQuestions).toEqual([{ key: 'q1', question: 'Q?' }]);
  });

  it('get before the migration is applied → defaults, available:false (no 500)', async () => {
    const { svc } = make(() => ({ data: null, error: { code: 'PGRST205', message: 'missing' } }));
    expect(await svc.get('t', B)).toMatchObject({ available: false, knowledgeStatus: 'idle', aiAutonomy: 'approve' });
  });

  it('an admin cannot change ai_autonomy (owner only)', async () => {
    const { svc, ops } = make(() => ({ data: { ai_autonomy: 'approve' }, error: null }));
    await expect(svc.update('t', 'u', B, 'admin', { aiAutonomy: 'auto' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(ops.some((o) => o.method === 'upsert')).toBe(false);
  });

  it('first save INSERTs snake_case fields scoped to the business and audits', async () => {
    const { svc, ops, audit } = make((o) => (o.method === 'insert' ? { data: { ...o.args[0], knowledge_status: 'idle' }, error: null } : { data: null, error: null }));
    const out = await svc.update('t', 'u', B, 'owner', {
      websiteUrl: 'https://app.raqmio.com/en', about: 'Agency', idealCustomer: 'SMBs',
      qualifyingQuestions: [{ key: 'business_type', question: 'What is your business?' }], aiAutonomy: 'auto',
    });
    const ins = ops.find((o) => o.method === 'insert')!;
    expect(ins.table).toBe('business_profiles');
    expect(ins.args[0]).toEqual({
      business_id: B, website_url: 'https://app.raqmio.com/en', about: 'Agency', ideal_customer: 'SMBs',
      qualifying_questions: [{ key: 'business_type', question: 'What is your business?' }], ai_autonomy: 'auto',
    });
    expect(out).toMatchObject({ websiteUrl: 'https://app.raqmio.com/en', aiAutonomy: 'auto' });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'business.profile_update', businessId: B }));
  });

  it('later saves UPDATE; an admin re-sending unchanged owner-only values does not trip the owner check', async () => {
    const stored = { ai_autonomy: 'auto', sales_playbook: { pitch: 'old', auto_send_payment_links: true } };
    const { svc, ops } = make((o) => (o.method === 'select' ? { data: stored, error: null } : { data: { ...stored, ...o.args[0] }, error: null }));
    await svc.update('t', 'u', B, 'admin', { aiAutonomy: 'auto', salesPlaybook: { pitch: 'new' }, about: 'x' });
    const up = ops.find((o) => o.method === 'update')!;
    expect(up.filters).toEqual([['eq', 'business_id', B]]);
    expect(up.args[0]).toEqual({ about: 'x', sales_playbook: { pitch: 'new', auto_send_payment_links: true } });
    expect(ops.some((o) => o.method === 'upsert' || o.method === 'insert')).toBe(false);
  });

  it('an admin cannot flip auto_send_payment_links', async () => {
    const { svc, ops } = make(() => ({ data: { ai_autonomy: 'approve', sales_playbook: {} }, error: null }));
    await expect(svc.update('t', 'u', B, 'admin', { salesPlaybook: { auto_send_payment_links: true } })).rejects.toBeInstanceOf(ForbiddenException);
    expect(ops.some((o) => o.method === 'update')).toBe(false);
  });

  it('update rejects duplicate question keys and private website URLs', async () => {
    const { svc } = make(() => ({ data: null, error: null }));
    await expect(svc.update('t', 'u', B, 'owner', { qualifyingQuestions: [{ key: 'a', question: 'One?' }, { key: 'a', question: 'Two?' }] })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.update('t', 'u', B, 'owner', { websiteUrl: 'https://169.254.169.254/' })).rejects.toBeTruthy();
  });

  it('learn refuses private targets with a generic message, and refuses a second concurrent crawl', async () => {
    const { svc } = make(() => ({ data: null, error: null }));
    await expect(svc.learn('t', 'u', B, 'https://10.0.0.1/')).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.learn('t', 'u', B)).rejects.toThrow('Add your website address first.');
    const busy = make(() => ({ data: { website_url: 'https://a.example', knowledge_status: 'learning', updated_at: new Date().toISOString() }, error: null }));
    await expect(busy.svc.learn('t', 'u', B)).rejects.toBeInstanceOf(ConflictException);
  });

  it('learn without the migration → 503 feature_unavailable', async () => {
    const { svc } = make(() => ({ data: null, error: { code: '42P01' } }));
    await expect(svc.learn('t', 'u', B, 'https://a.example')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('learn marks learning, crawls in the background with the caller token, stores chunks, marks ready', async () => {
    const { svc, ops } = make(() => ({ data: null, error: null }));
    svc.crawlOptions = {
      fetcher: (async (url: string) => url.endsWith('/robots.txt')
        ? { url, status: 404, contentType: 'text/html', body: '', truncated: false }
        : { url, status: 200, contentType: 'text/html; charset=utf-8', truncated: false, body: '<title>Pricing</title><p>Starter 799 EGP a month, Pro 1,199 EGP, Business 2,999 EGP.</p>' }) as any,
    };
    const r = await svc.learn('t', 'u', B, 'https://app.raqmio.com/en/pricing');
    expect(r).toMatchObject({ status: 'learning', url: 'https://app.raqmio.com/en/pricing' });
    await settleBackground();
    const del = ops.find((o) => o.table === 'business_knowledge' && o.method === 'delete')!;
    // R6: only crawled rows (source_url set) are replaced; owner-written faq/policy/product/manual rows stay.
    expect(del.filters).toEqual([['eq', 'business_id', B], ['not', 'source_url', 'is null']]);
    const ins = ops.find((o) => o.table === 'business_knowledge' && o.method === 'insert')!;
    expect(ins.args[0]).toHaveLength(1);
    expect(ins.args[0][0]).toMatchObject({ business_id: B, kind: 'product', title: 'Pricing', source_url: 'https://app.raqmio.com/en/pricing' });
    expect(ins.args[0][0].content_hash).toMatch(/^[0-9a-f]{64}$/);
    const done = ops.filter((o) => o.table === 'business_profiles' && o.method === 'update').pop()!;
    expect(done.args[0]).toMatchObject({ knowledge_status: 'ready', knowledge_pages: 1 });
  });

  it('a failed crawl is recorded as failed with a generic message (no internal detail)', async () => {
    const { svc, ops } = make(() => ({ data: null, error: null }));
    svc.crawlOptions = { fetcher: (async () => { throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.7:443'), { code: 'ECONNREFUSED' }); }) as any };
    await svc.crawlAndStore('t', 'u', B, 'https://a.example/');
    const done = ops.filter((o) => o.table === 'business_profiles' && o.method === 'update').pop()!;
    expect(done.args[0].knowledge_status).toBe('failed');
    expect(done.args[0].knowledge_error).not.toMatch(/10\.0\.0\.7|ECONNREFUSED/);
  });

  it('search calls the RPC with the scoped business id', async () => {
    const { svc, client } = make((o) => (o.table === 'rpc:search_business_knowledge' ? { data: [{ id: 'k1', kind: 'product', title: 'Plans', source_url: 'https://a', snippet: 'Pro 1,199', rank: 0.5 }], error: null } : { data: null, error: null }));
    const r = await svc.search('t', B, 'pro price', 5);
    expect(client.rpc).toHaveBeenCalledWith('search_business_knowledge', { p_business_id: B, p_query: 'pro price', p_limit: 5 });
    expect(r.results[0]).toEqual({ id: 'k1', kind: 'product', title: 'Plans', sourceUrl: 'https://a', snippet: 'Pro 1,199', rank: 0.5 });
  });
});

describe('sales context', () => {
  it('is null without a profile row (payload stays as before)', async () => {
    const d = db(() => ({ data: null, error: null }));
    expect(await loadSalesContext(d.client, B, { query: 'price' })).toBeNull();
  });
  it('builds profile + questions + knowledge + known qualification', async () => {
    const d = db((o) => {
      if (o.table === 'business_profiles') return { data: { about: 'Agency', ideal_customer: 'SMB', website_url: 'https://a', qualifying_questions: ['Type?'], sales_playbook: { pitch: 'p' } }, error: null };
      if (o.table === 'businesses') return { data: { business_type: 'agency' }, error: null };
      if (o.table === 'lead_qualifications') return { data: { answers: { team_size: 3 }, fit: 'unknown', stage: 'qualifying', fit_score: 20 }, error: null };
      if (o.table === 'rpc:search_business_knowledge') return { data: [{ title: 'Plans', source_url: 'https://a/p', snippet: 'x'.repeat(900) }], error: null };
      return { data: null, error: null };
    });
    const s = (await loadSalesContext(d.client, B, { query: 'how much is pro', customerId: 'c1' }))!;
    expect(s.profile).toEqual({ about: 'Agency', ideal_customer: 'SMB', website_url: 'https://a', business_type: 'agency' });
    expect(s.qualifying_questions).toEqual([{ key: 'q1', question: 'Type?' }]);
    expect(s.knowledge[0].snippet).toHaveLength(600);
    expect(s.qualification).toEqual({ answers: { team_size: 3 }, fit: 'unknown', stage: 'qualifying', fit_score: 20 });
  });
  it('keeps only answers + the buy signal from model output (fit/stage ignored)', () => {
    const q = readModelQualification({
      answers: { team_size: 4, 'Bad Key': 'x', main_needs: ['crm', 5, 'pos'], nested: { a: 1 }, city: 'c'.repeat(400) },
      fit: 'fit', stage: 'won', fit_score: 100, ready_to_buy: true,
    })!;
    expect(q).toEqual({ answers: { team_size: 4, main_needs: ['crm', 'pos'], city: 'c'.repeat(300) }, readyToBuy: true });
    expect(readModelQualification({ answers: {}, ready_to_buy: 'yes' })!.readyToBuy).toBe(false);
    expect(readModelQualification(null)).toBeNull();
  });
});

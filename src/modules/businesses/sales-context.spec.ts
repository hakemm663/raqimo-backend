import { AGENT_MAX_QUESTIONS, boundedObject, loadSalesContext } from './sales-context';

/** C1 contract: a DTO-maximum profile must fit the ai-agent's SalesContext limits (main.py: 12 questions, 6000-char objects). */
const B = '7031393b-e9f7-4512-9d3e-35ba4f8f9cd9';
const big = (n: number) => 'x'.repeat(n);
const maxProfile = {
  website_url: `https://app.raqmio.com/${big(2000)}`,
  about: big(8000), ideal_customer: big(4000),
  qualifying_questions: Array.from({ length: 30 }, (_, i) => ({ key: `q_${i}`, question: big(300), required: true })),
  sales_playbook: {
    pitch: big(5000), objections: Array.from({ length: 40 }, () => big(400)), closing: big(3000),
    preset: 'raqimo_saas', offers: [{ kind: 'annual', name: '2 months free' }, { kind: 'percent', value: 10, name: '10% launch' }],
  },
};
const db = (prevAnswers: any) => ({
  from: (table: string) => {
    const q: any = new Proxy({}, {
      get(_t, prop: string) {
        const answer = () => table === 'business_profiles' ? { data: maxProfile, error: null }
          : table === 'businesses' ? { data: { business_type: 'agency' }, error: null }
            : table === 'lead_qualifications' ? { data: { answers: prevAnswers, fit: 'unknown', stage: 'qualifying', fit_score: 10 }, error: null }
              : { data: null, error: null };
        if (prop === 'then') return (res: any, rej: any) => Promise.resolve(answer()).then(res, rej);
        if (prop === 'maybeSingle' || prop === 'single') return () => Promise.resolve(answer());
        return () => q;
      },
    });
    return q;
  },
  rpc: async () => ({ data: [], error: null }),
});

describe('C1 loadSalesContext stays inside the agent contract', () => {
  it('DTO-maximum profile + oversize answers → ≤12 questions, every object ≤ 6000 JSON chars, priority keys kept', async () => {
    const answers = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, big(200)]));
    const ctx = (await loadSalesContext(db(answers) as any, B, { query: 'price', customerId: '9a9a9a9a-1111-4222-8333-444455556666' }))!;
    expect(ctx.qualifying_questions.length).toBe(AGENT_MAX_QUESTIONS);
    for (const part of [ctx.profile, ctx.playbook, ctx.qualification]) expect(JSON.stringify(part).length).toBeLessThanOrEqual(6000);
    expect(ctx.playbook).toMatchObject({ preset: 'raqimo_saas', offers: maxProfile.sales_playbook.offers });
    expect(ctx.profile.about!.length).toBe(2000);
  });

  it('boundedObject leaves small objects untouched and never returns non-objects', () => {
    const small = { pitch: 'Run your business in one app' };
    expect(boundedObject(small, 6000)).toBe(small);
    expect(boundedObject('x' as any, 10)).toEqual({});
    expect(boundedObject([1, 2] as any, 10)).toEqual({});
  });
});

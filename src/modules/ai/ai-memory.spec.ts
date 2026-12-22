import { AiService } from './ai.service';

/** Chainable fake PostgREST builder that records calls and resolves to `result`. */
function fakeDb(existingKeys: string[] = []) {
  const inserted: any[] = [];
  const db: any = {
    inserted,
    from: () => {
      const b: any = { _insert: false };
      for (const m of ['select', 'eq', 'in', 'or', 'order', 'limit']) b[m] = () => b;
      b.insert = (rows: any[]) => { inserted.push(...rows); return Promise.resolve({ error: null }); };
      b.then = (res: any) => res({ data: existingKeys.map((key) => ({ key, value: 'old fact' })), error: null });
      return b;
    },
  };
  return db;
}

const svc = () => new AiService({} as any, {} as any, {} as any, {} as any, {} as any, { record: jest.fn() } as any, {} as any, { ready: () => false } as any, {} as any);

describe('AI memory persistence', () => {
  it('saves new "remember" facts with a stable key, capped at 200 chars and 5 facts', async () => {
    const db = fakeDb();
    const facts = ['We offer a 7-day free trial', 'x'.repeat(300), '', 'a', 'b', 'c', 'd'];
    await (svc() as any).saveMemory(db, 'biz-1', facts);
    expect(db.inserted).toHaveLength(5);
    expect(db.inserted[0]).toMatchObject({ business_id: 'biz-1', scope: 'business', value: 'We offer a 7-day free trial', source: 'owner' });
    expect(db.inserted[0].key).toMatch(/^fact_[0-9a-f]{24}$/);
    expect(db.inserted[1].value).toHaveLength(200);
  });

  it('does not insert a fact that is already stored (same text → same key)', async () => {
    const first = fakeDb();
    await (svc() as any).saveMemory(first, 'biz-1', ['We offer a 7-day free trial']);
    const key = first.inserted[0].key;
    const again = fakeDb([key]);
    await (svc() as any).saveMemory(again, 'biz-1', ['we offer a 7-day FREE trial'.replace('FREE', 'free')]);
    expect(again.inserted).toHaveLength(0);
  });

  it('ignores non-arrays and empty input', async () => {
    const db = fakeDb();
    await (svc() as any).saveMemory(db, 'biz-1', undefined);
    await (svc() as any).saveMemory(db, 'biz-1', []);
    expect(db.inserted).toHaveLength(0);
  });

  it('loads stored facts as plain strings', async () => {
    const out = await (svc() as any).loadMemory(fakeDb(['k1']), 'biz-1');
    expect(out).toEqual(['old fact']);
  });
});

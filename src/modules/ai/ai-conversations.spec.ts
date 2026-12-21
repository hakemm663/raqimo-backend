import { NotFoundException } from '@nestjs/common';
import { AiService } from './ai.service';

/** A thenable query-builder stub: every chain method returns itself; awaiting it yields `result`. */
function chain(result: { data: unknown; error: unknown }) {
  const c: any = {};
  for (const m of ['select', 'eq', 'in', 'not', 'order', 'limit', 'ilike', 'update', 'delete', 'insert']) c[m] = jest.fn(() => c);
  c.maybeSingle = jest.fn(async () => result);
  c.then = (ok: any, ko: any) => Promise.resolve(result).then(ok, ko);
  return c;
}
function service(tables: Record<string, any>) {
  const supabase = { forUser: jest.fn(() => ({ from: (t: string) => tables[t] })) } as any;
  return new AiService(supabase, {} as any, {} as any, {} as any, {} as any, { record: jest.fn() } as any, {} as any, { ready: () => false } as any, {} as any);
}

describe('AI conversation history', () => {
  it('titles a conversation from its first question: one line, at most 80 characters', () => {
    expect(AiService.titleFrom('  Who owes\n me   money? ')).toBe('Who owes me money?');
    expect(AiService.titleFrom('x'.repeat(120))).toHaveLength(80);
    expect(AiService.titleFrom('')).toBeNull();
    expect(AiService.titleFrom(undefined)).toBeNull();
  });

  it('lists newest first, fills old untitled rows from the first question, hides empty shells', async () => {
    const convs = chain({ data: [
      { id: 'a', title: 'Cash this month', created_at: '2026-12-21', updated_at: '2026-12-22' },
      { id: 'b', title: null, created_at: '2026-12-20', updated_at: null },
      { id: 'c', title: null, created_at: '2026-12-19', updated_at: null },
    ], error: null });
    const msgs = chain({ data: [{ conversation_id: 'b', content: 'Who owes me the most?', created_at: '2026-12-20' }], error: null });
    const svc = service({ ai_conversations: convs, ai_messages: msgs });
    const out = await svc.listConversations('t', 'u', 'biz');
    expect(out.conversations.map((c) => [c.id, c.title])).toEqual([['a', 'Cash this month'], ['b', 'Who owes me the most?']]);
    expect(convs.eq).toHaveBeenCalledWith('user_id', 'u');
    expect(convs.order).toHaveBeenCalledWith('updated_at', { ascending: false, nullsFirst: false });
  });

  it('escapes LIKE wildcards in the search term', async () => {
    const convs = chain({ data: [], error: null });
    await service({ ai_conversations: convs }).listConversations('t', 'u', 'biz', { q: '50%_off' });
    expect(convs.ilike).toHaveBeenCalledWith('title', '%50\\%\\_off%');
  });

  it('404s when the conversation is not the caller\'s (get, rename, delete)', async () => {
    const none = () => chain({ data: null, error: null });
    await expect(service({ ai_conversations: none() }).getConversation('t', 'u', 'biz', 'x')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service({ ai_conversations: none() }).renameConversation('t', 'u', 'biz', 'x', 'New')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service({ ai_conversations: none() }).deleteConversation('t', 'u', 'biz', 'x')).rejects.toBeInstanceOf(NotFoundException);
  });
});

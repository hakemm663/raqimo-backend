import { AlertsService } from '../audit/alerts.service';
import { InvoiceParser } from '../invoice-parser.service';
import { ProposalExecutor } from '../proposals/proposal-executor.service';
import { prepareProposal } from '../proposals/proposal-preparer';
import { ReminderTextService } from '../proposals/reminder-text.service';

/** One answer per query, in order, for a table (or `rpc:<name>`). The last one repeats. */
export type Script = Record<string, Array<{ data?: unknown; error?: unknown }>>;
export interface Call { table: string; op: string; args: unknown[] }

/** A PostgREST-shaped fake: every filter chains, awaiting it gives the next scripted answer. */
export function fakeDb(script: Script) {
  const calls: Call[] = [];
  const next = (key: string) => {
    const queue = script[key];
    if (!queue?.length) return { data: null, error: null };
    const answer = queue.length > 1 ? queue.shift()! : queue[0];
    return { data: answer.data ?? null, error: answer.error ?? null };
  };
  const chain = (table: string): any => new Proxy({}, {
    get(_t, op: string) {
      if (op === 'then') {
        const p = Promise.resolve(next(table));
        return p.then.bind(p);
      }
      return (...args: unknown[]) => { calls.push({ table, op, args }); return chain(table); };
    },
  });
  return {
    calls,
    from: (table: string) => chain(table),
    rpc: (name: string, args: unknown) => { calls.push({ table: `rpc:${name}`, op: 'rpc', args: [args] }); return chain(`rpc:${name}`); },
  };
}

export interface HarnessDeps {
  db: ReturnType<typeof fakeDb>;
  invoices?: object; payments?: object; customers?: object; agent?: object; actions?: object; moduleRef?: object;
}

/**
 * The one place that knows how the AI module is wired. Behaviour tests go
 * through it, so the module can be reorganised without touching an assertion.
 */
export function aiHarness(d: HarnessDeps) {
  const audit = { record: jest.fn() };
  const supabase = { forUser: () => d.db } as any;
  const agent = (d.agent ?? { ready: () => false }) as any;
  const executor = new ProposalExecutor(
    supabase, (d.invoices ?? {}) as any, (d.payments ?? {}) as any, (d.customers ?? {}) as any, audit as any,
    (d.actions ?? { isAgentAction: () => false }) as any, new ReminderTextService(supabase), d.moduleRef as any,
  );
  const alerts = new AlertsService(supabase);
  const parser = new InvoiceParser(supabase, agent);
  return {
    audit,
    prepare: (tool: string, raw: Record<string, unknown>, ar = false) => prepareProposal(d.db as any, 'biz-1', tool, raw, 'EGP', ar),
    confirm: (id = 'call-1') => executor.confirm('jwt', 'user-1', 'biz-1', id),
    reject: (id = 'call-1') => executor.reject('jwt', 'user-1', 'biz-1', id),
    alerts: () => alerts.alerts('jwt', 'biz-1'),
    parseInvoice: (transcript: string) => parser.parseInvoice('jwt', 'biz-1', { transcript } as any),
  };
}

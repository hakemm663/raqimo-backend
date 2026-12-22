/**
 * A tiny supabase-js double for the automation specs: every `from(table)` chain
 * is recorded as one Op (action, payload, filters) and answered by `handler`.
 * Not a database — just enough to assert what a service asks for and to script
 * what it gets back (including unique-violation retries).
 */
export interface Op {
  table: string;
  action: 'select' | 'insert' | 'update' | 'upsert' | 'delete';
  payload?: any;
  opts?: any;
  filters: [string, any[]][];
}
export type Reply = { data?: any; error?: any; count?: number | null };

const WRITES = ['insert', 'update', 'upsert', 'delete'];

export function fakeDb(handler: (op: Op) => Reply | undefined) {
  const log: Op[] = [];
  const client: any = {
    from(table: string) {
      const op: Op = { table, action: 'select', filters: [] };
      const q: any = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') {
            return (res: any, rej: any) => {
              log.push(op);
              return Promise.resolve({ data: null, error: null, count: null, ...(handler(op) ?? {}) }).then(res, rej);
            };
          }
          return (...args: any[]) => {
            if (WRITES.includes(prop)) { op.action = prop as Op['action']; op.payload = args[0]; op.opts = args[1]; }
            else if (prop === 'select') { if (op.action === 'select') op.opts = args[1]; }
            else op.filters.push([prop, args]);
            return q;
          };
        },
      });
      return q;
    },
    rpc: async () => ({ data: null, error: null }),
  };
  return { client, log };
}

/** Value of the first `eq(column, value)` filter on an op, if any. */
export const eqOf = (op: Op, column: string) => op.filters.find(([f, a]) => f === 'eq' && a[0] === column)?.[1][1];
export const has = (op: Op, filter: string) => op.filters.some(([f]) => f === filter);

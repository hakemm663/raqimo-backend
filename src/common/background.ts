import { Logger } from '@nestjs/common';
import { waitUntil } from '@vercel/functions';

const log = new Logger('Background');
const pending = new Set<Promise<void>>();

/**
 * Runs work after the HTTP response is sent.
 *
 * On Vercel, `waitUntil` keeps the function alive until the promise settles
 * (same timeout as the function: vercel.com/docs/functions/functions-api-reference/vercel-functions-package#waituntil).
 * Off Vercel (local Node server) it is a no-op and the long-running process
 * simply finishes the promise. Errors are logged, never thrown.
 */
export function runInBackground(name: string, task: () => Promise<unknown>): Promise<void> {
  const p: Promise<void> = Promise.resolve()
    .then(task)
    .then(() => undefined, (e: unknown) => { log.error(`${name} failed: ${e instanceof Error ? e.message : String(e)}`); })
    .finally(() => { pending.delete(p); });
  pending.add(p);
  waitUntil(p);
  return p;
}

/** Resolves when every background task started so far has settled (tests, graceful shutdown). */
export async function settleBackground(): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending]);
}

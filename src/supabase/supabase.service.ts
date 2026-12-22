import { Injectable, Logger } from '@nestjs/common';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { loadEnv } from '../config/env';

/**
 * Two very different clients. Which one a request uses is the single most
 * important security decision in this codebase.
 *
 *   forUser(jwt)  — carries the caller's own access token. PostgREST runs
 *                   every query as that user, so row level security applies.
 *                   A bug in a controller still cannot leak another
 *                   business's data, because the database refuses it.
 *
 *   admin()       — service role, bypasses row level security entirely.
 *                   Used ONLY where there is no authenticated user to act
 *                   as: payment provider webhooks and scheduled renewals.
 *                   Never reachable from a user-facing route.
 *
 * Everything user-facing must go through forUser(). If you find yourself
 * reaching for admin() in a controller, the design is wrong.
 */
@Injectable()
export class SupabaseService {
  private readonly logger = new Logger(SupabaseService.name);
  private readonly env = loadEnv();
  private adminClient: SupabaseClient | null = null;

  /**
   * `timeoutMs` bounds every PostgREST call made with this client (supabase-js has
   * no timeout of its own), so a stalled database call fails instead of hanging
   * the request. Used on latency-sensitive paths such as /ai/ask.
   */
  forUser(accessToken: string, opts: { timeoutMs?: number } = {}): SupabaseClient {
    // S2: the service-role key is never a "user token" — as a Bearer it silently turns RLS and
    // auth.uid()-based triggers off for that whole chain. Paths with no user use admin(), explicitly.
    const svc = this.env.SUPABASE_SERVICE_ROLE_KEY;
    if (svc && accessToken === svc) throw new Error('forUser() refuses the service-role key; use admin() with an explicit business filter.');
    return createClient(this.env.SUPABASE_URL, this.env.SUPABASE_ANON_KEY, {
      global: {
        headers: { Authorization: `Bearer ${accessToken}` },
        ...(opts.timeoutMs ? { fetch: timedFetch(opts.timeoutMs) } : {}),
      },
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }

  /** Anonymous client — public invoice links only. */
  anon(): SupabaseClient {
    return createClient(this.env.SUPABASE_URL, this.env.SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }

  admin(): SupabaseClient {
    if (!this.env.SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error(
        'SUPABASE_SERVICE_ROLE_KEY is not configured. admin() bypasses RLS and is ' +
          'only available where the service-role key is set (Paymob webhook, scheduled jobs).',
      );
    }
    if (!this.adminClient) {
      this.adminClient = createClient(this.env.SUPABASE_URL, this.env.SUPABASE_SERVICE_ROLE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
    }
    return this.adminClient;
  }

}

/** fetch that aborts after `ms`, keeping any signal the caller passed. */
export function timedFetch(ms: number): typeof fetch {
  return (input, init) => {
    const timeout = AbortSignal.timeout(ms);
    return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
  };
}

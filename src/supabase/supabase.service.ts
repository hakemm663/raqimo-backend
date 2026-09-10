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

  forUser(accessToken: string): SupabaseClient {
    return createClient(this.env.SUPABASE_URL, this.env.SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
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

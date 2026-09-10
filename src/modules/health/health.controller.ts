import { Controller, Get } from '@nestjs/common';
import { Public } from '../../common/decorators/public.decorator';
import { SupabaseService } from '../../supabase/supabase.service';
import { loadEnv } from '../../config/env';

@Controller('health')
export class HealthController {
  constructor(private readonly supabase: SupabaseService) {}

  @Public()
  @Get()
  async health() {
    const env = loadEnv();
    let database = 'unknown';
    try {
      const { error } = await this.supabase.anon().from('businesses').select('id').limit(1);
      // An RLS denial still proves we reached Postgres.
      database = error && error.code !== 'PGRST301' ? `error: ${error.code}` : 'reachable';
    } catch {
      database = 'unreachable';
    }
    return {
      status: 'ok',
      service: 'raqimo-api',
      environment: env.NODE_ENV,
      database,
      features: { ai: !!env.GROQ_API_KEY, paymob: env.PAYMOB_ENABLED, eta: env.ETA_ENABLED },
      timestamp: new Date().toISOString(),
    };
  }
}

import { Controller, Get, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../../common/decorators/public.decorator';
import { SupabaseService } from '../../supabase/supabase.service';
import { loadEnv } from '../../config/env';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(private readonly supabase: SupabaseService) {}

  @ApiOperation({ summary: 'Liveness / readiness probe — public, no auth required' })
  @ApiOkResponse({
    description: 'Service health snapshot',
    schema: {
      example: {
        status: 'ok', service: 'raqimo-api', environment: 'production', database: 'reachable',
        features: { ai: true, paymob: false, eta: false }, timestamp: '2026-09-10T00:00:00.000Z',
      },
    },
  })
  @Public()
  @Get()
  async health(@Res({ passthrough: true }) res: Response) {
    const env = loadEnv();
    const started = Date.now();
    let database = 'unknown';
    try {
      const { error } = await this.supabase.anon().from('businesses').select('id').limit(1);
      // An RLS denial still proves we reached Postgres.
      database = error && error.code !== 'PGRST301' ? `error: ${error.code}` : 'reachable';
    } catch {
      database = 'unreachable';
    }
    const ok = database === 'reachable';
    // A load balancer / uptime monitor should see the outage, not a 200.
    if (!ok) res.status(503);
    res.setHeader('Cache-Control', 'no-store');
    return {
      status: ok ? 'ok' : 'degraded',
      version: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? process.env.npm_package_version ?? 'dev',
      region: process.env.VERCEL_REGION ?? null,
      dbLatencyMs: Date.now() - started,
      service: 'raqimo-api',
      environment: env.NODE_ENV,
      database,
      features: {
        ai: !!(env.AI_AGENT_URL && env.AI_AGENT_KEY), paymob: env.PAYMOB_ENABLED, eta: env.ETA_ENABLED,
        email: !!(env.MAILJET_API_KEY && env.MAILJET_SECRET_KEY),
      },
      timestamp: new Date().toISOString(),
    };
  }
}

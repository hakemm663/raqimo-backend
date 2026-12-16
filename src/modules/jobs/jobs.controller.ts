import { Body, Controller, ForbiddenException, Get, Headers, HttpCode, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { timingSafeEqual } from 'node:crypto';
import { Public } from '../../common/decorators/public.decorator';
import { JobsService } from './jobs.service';
import { loadEnv } from '../../config/env';

/**
 * Cron endpoints — not part of the public API surface, authenticated only by
 * the shared CRON_SECRET, never a user JWT.
 *
 *   - Vercel Cron calls GET with `Authorization: Bearer <CRON_SECRET>`
 *     (configured in vercel.json → "crons").
 *   - Any other scheduler can POST with `X-Cron-Secret: <CRON_SECRET>`.
 */
@ApiExcludeController()
@Controller('jobs')
export class JobsController {
  constructor(private readonly jobs: JobsService) {}

  @Public()
  @Get('run-daily')
  runDailyVercel(@Headers('authorization') auth?: string) {
    this.assertSecret(auth?.startsWith('Bearer ') ? auth.slice(7) : undefined);
    return this.jobs.runDaily();
  }

  @Public()
  @Post('run-daily')
  @HttpCode(200)
  runDaily(@Headers('x-cron-secret') secret?: string) {
    this.assertSecret(secret);
    return this.jobs.runDaily();
  }

  @Public()
  @Get('run-events')
  runEventsVercel(@Headers('authorization') auth?: string) {
    this.assertSecret(auth?.startsWith('Bearer ') ? auth.slice(7) : undefined);
    return this.jobs.runEvents();
  }

  @Public()
  @Post('run-events')
  @HttpCode(200)
  runEvents(@Headers('x-cron-secret') secret?: string) {
    this.assertSecret(secret);
    return this.jobs.runEvents();
  }

  /**
   * Lifecycle emails only (welcome, trial countdown, trial ended), optionally
   * for one business — for support and for testing an email change without
   * running the whole daily job.
   */
  @Public()
  @Post('run-lifecycle')
  @HttpCode(200)
  runLifecycle(@Headers('x-cron-secret') secret?: string, @Body() body?: { businessId?: string }) {
    this.assertSecret(secret);
    const id = typeof body?.businessId === 'string' && /^[0-9a-f-]{36}$/i.test(body.businessId) ? body.businessId : undefined;
    return this.jobs.runLifecycle(id);
  }

  private assertSecret(given?: string) {
    const expected = loadEnv().CRON_SECRET;
    const ok = !!expected && !!given && given.length === expected.length &&
      timingSafeEqual(Buffer.from(given), Buffer.from(expected));
    if (!ok) throw new ForbiddenException('Invalid or missing cron secret.');
  }
}

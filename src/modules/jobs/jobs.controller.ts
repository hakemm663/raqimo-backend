import { Controller, ForbiddenException, Headers, HttpCode, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Public } from '../../common/decorators/public.decorator';
import { JobsService } from './jobs.service';
import { loadEnv } from '../../config/env';

/**
 * Cron endpoints. Not part of the public API surface — authenticated only by a
 * shared secret sent as X-Cron-Secret, never a user JWT.
 */
@ApiExcludeController()
@Controller('jobs')
export class JobsController {
  constructor(private readonly jobs: JobsService) {}

  @Public()
  @Post('run-daily')
  @HttpCode(200)
  runDaily(@Headers('x-cron-secret') secret?: string) {
    const expected = loadEnv().CRON_SECRET;
    if (!expected || secret !== expected) {
      throw new ForbiddenException('Invalid or missing cron secret.');
    }
    return this.jobs.runDaily();
  }
}

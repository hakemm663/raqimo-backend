import 'dotenv/config'; // load .env before config/env.ts reads process.env (local only)
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { applyAppConfig } from './bootstrap';

/**
 * Single entrypoint for every environment:
 *   - Local dev / Railway / Render — runs this file, listens on PORT.
 *   - Vercel — its zero-config NestJS builder detects this file (it imports
 *     @nestjs/core and calls app.listen) and wraps it as one serverless Function.
 *
 * Keep the direct `@nestjs/core` import here: Vercel's entrypoint detector scans
 * this file for it. Moving it behind another module breaks detection with
 * "No entrypoint found which imports nestjs".
 */
async function bootstrap() {
  const logger = new Logger('Bootstrap');

  const app = await NestFactory.create(AppModule, { bufferLogs: false });
  const env = applyAppConfig(app);

  const port = process.env.PORT ?? env.PORT ?? 3000;
  await app.listen(port);

  logger.log(`Raqimo API listening on :${port} (prefix /${env.API_PREFIX})`);
  logger.log(`  AI (Groq): ${env.GROQ_API_KEY ? 'on' : 'off'}`);
  logger.log(`  Paymob:    ${env.PAYMOB_ENABLED ? 'on' : 'off'}`);
  logger.log(`  ETA:       ${env.ETA_ENABLED ? 'on' : 'off'}`);
}

bootstrap().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('\nFailed to start:\n', err instanceof Error ? err.message : err, '\n');
  process.exit(1);
});

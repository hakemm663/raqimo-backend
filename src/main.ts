import { NestExpressApplication } from '@nestjs/platform-express';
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

  // Safety net: a stray background rejection (e.g. a fire-and-forget audit or
  // notification write) must never take the whole API process down. Log it and
  // keep serving. Real request errors are still handled by Nest's exception layer.
  process.on('unhandledRejection', (reason) => {
    logger.error(`Unhandled promise rejection: ${reason instanceof Error ? reason.stack : reason}`);
  });
  process.on('uncaughtException', (err) => {
    logger.error(`Uncaught exception: ${err.stack || err.message}`);
  });

  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: false, rawBody: true }); // rawBody: Meta webhook signatures
  // Workspace module saves (e.g. a busy task board) can exceed Express's 100 kB
  // default; the database still caps each collection at ~2 MB.
  app.useBodyParser('json', { limit: '2mb' });
  const env = applyAppConfig(app);

  const port = process.env.PORT ?? env.PORT ?? 3000;
  await app.listen(port);

  logger.log(`Raqimo API listening on :${port} (prefix /${env.API_PREFIX})`);
  logger.log(`  AI agent: ${env.AI_AGENT_URL && env.AI_AGENT_KEY ? 'connected' : 'off'}`);
  logger.log(`  Paymob:    ${env.PAYMOB_ENABLED ? 'on' : 'off'}`);
  logger.log(`  ETA:       ${env.ETA_ENABLED ? 'on' : 'off'}`);
}

bootstrap().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('\nFailed to start:\n', err instanceof Error ? err.message : err, '\n');
  process.exit(1);
});

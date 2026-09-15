import 'dotenv/config'; // load .env before config/env.ts reads process.env
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { createApp } from './bootstrap';
import { loadEnv } from './config/env';

/**
 * Long-running entry point — local development and any always-on host
 * (Railway, Render, a VM, Docker). Vercel serverless uses api/index.ts instead.
 */
async function main() {
  const logger = new Logger('Bootstrap');
  const env = loadEnv();

  const app = await createApp();
  await app.listen(env.PORT, '0.0.0.0');

  logger.log(`Raqimo API on http://localhost:${env.PORT}/${env.API_PREFIX}`);
  logger.log(`  AI (Groq): ${env.GROQ_API_KEY ? 'on' : 'off'}`);
  logger.log(`  Paymob:    ${env.PAYMOB_ENABLED ? 'on' : 'off'}`);
  logger.log(`  ETA:       ${env.ETA_ENABLED ? 'on' : 'off'}`);
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('\nFailed to start:\n', err instanceof Error ? err.message : err, '\n');
  process.exit(1);
});

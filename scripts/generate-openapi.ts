/**
 * Headless OpenAPI generator — emits openapi.json without starting a server.
 *
 * Why a dedicated script: the app currently writes openapi.json as a side-effect
 * of a full boot (src/bootstrap.ts), which needs a listening port and a live
 * environment. CI needs to PRODUCE and DIFF the API contract deterministically,
 * so this creates the Nest application context, builds the Swagger document with
 * the SAME DocumentBuilder config as production, writes the file, and exits.
 *
 * Usage (run via `npm run openapi`, which builds first):
 *   npm run openapi                                 # writes ./openapi.json
 *   OPENAPI_OUT=build/openapi.json npm run openapi
 *
 * It imports the COMPILED app from dist/ on purpose: the @nestjs/swagger CLI
 * plugin (nest-cli.json → compilerOptions.plugins) injects the DTO metadata
 * (`_OPENAPI_METADATA_FACTORY`) only during `nest build`. Importing the raw
 * TypeScript sources through a transpile-only runner skips that transform and
 * yields an empty `components.schemas`. Always generate against dist.
 *
 * Exit code is non-zero on any failure so CI fails loudly.
 */
import 'reflect-metadata';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

// Seed the minimum env the module graph validates at import time, BEFORE any
// src module (which imports config/env.ts) is loaded. Real secrets are never
// needed to enumerate routes/DTOs; these are inert placeholders. A real
// environment (.env) still wins because we only fill what is missing.
function seedEnvDefaults() {
  const fill = (k: string, v: string) => {
    if (!process.env[k] || process.env[k] === '') process.env[k] = v;
  };
  fill('NODE_ENV', 'development');
  fill('SUPABASE_URL', 'https://openapi.local.supabase.co');
  fill('SUPABASE_ANON_KEY', 'openapi-anon-key-'.padEnd(40, 'x'));
  // Keep optional integrations off so assertFeature() doesn't demand creds.
  fill('PAYMOB_ENABLED', 'false');
  fill('ETA_ENABLED', 'false');
}

async function main() {
  seedEnvDefaults();

  // Imported AFTER env is seeded so config/env.ts validation passes.
  // From dist/ (compiled) so the @nestjs/swagger plugin metadata is present —
  // see the header note. `npm run openapi` runs `nest build` first.
  const distRoot = resolve(__dirname, '../dist');
  if (!existsSync(resolve(distRoot, 'app.module.js'))) {
    throw new Error(
      `dist/app.module.js not found at ${distRoot}. Run \`npm run build\` first (\`npm run openapi\` does this automatically).`,
    );
  }
  const { AppModule } = await import(resolve(distRoot, 'app.module.js'));
  const { loadEnv } = await import(resolve(distRoot, 'config/env.js'));
  const env = loadEnv();

  // createApplicationContext: builds the full DI graph WITHOUT an HTTP listener.
  // SwaggerModule.createDocument still introspects controllers/routes from it.
  const app = await NestFactory.create(AppModule, { logger: false });
  app.setGlobalPrefix(env.API_PREFIX);

  const config = new DocumentBuilder()
    .setTitle('Raqimo API')
    .setDescription(
      'Business-finance backend for Raqimo (رقيمو). Single source of truth for the Flutter and web clients. ' +
        'All routes are under /api/v1. Send the Supabase access token as a Bearer token, and the target business ' +
        'as the X-Business-Id header on business-scoped routes.',
    )
    .setVersion('0.1.0')
    .addServer(`${env.APP_PUBLIC_URL}`, 'Configured public URL')
    .addBearerAuth(
      { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Supabase access token' },
      'supabase-jwt',
    )
    .build();

  const document = SwaggerModule.createDocument(app, config);

  const outPath = resolve(process.cwd(), process.env.OPENAPI_OUT || 'openapi.json');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(document, null, 2) + '\n');

  await app.close();

  const pathCount = Object.keys(document.paths || {}).length;
  const schemaCount = Object.keys(document.components?.schemas || {}).length;
  // eslint-disable-next-line no-console
  console.log(`openapi.json written → ${outPath} (${pathCount} paths, ${schemaCount} schemas)`);
  if (pathCount === 0) {
    throw new Error('OpenAPI document has 0 paths — generation is wrong.');
  }
  if (schemaCount === 0) {
    throw new Error(
      'OpenAPI document has 0 schemas — the @nestjs/swagger plugin metadata is missing. ' +
        'Generate against dist/ (run `npm run build` first).',
    );
  }
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('generate-openapi failed:', err instanceof Error ? err.stack : err);
  process.exit(1);
});

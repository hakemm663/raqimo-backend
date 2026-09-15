import 'reflect-metadata';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { assertFeature, loadEnv, type Env } from './config/env';

/**
 * Builds and fully configures the Nest application WITHOUT calling listen().
 *
 * Both entry points share this so local and production behave identically:
 *   - src/main.ts        (local + long-running host: calls createApp() then listen())
 *   - api/index.ts       (Vercel serverless: calls createApp() then init(), no listen)
 */
export async function createApp(): Promise<INestApplication> {
  const env = loadEnv();

  // Fail fast if an enabled integration is missing its credentials.
  assertFeature(env, 'paymob');
  assertFeature(env, 'eta');

  const app = await NestFactory.create(AppModule, { bufferLogs: false });

  app.use(helmet());
  app.enableCors(buildCorsOptions(env));
  app.setGlobalPrefix(env.API_PREFIX);

  configureSwagger(app, env);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // strip unknown fields
      forbidNonWhitelisted: true, // reject requests that send them
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();

  return app;
}

/**
 * CORS policy.
 *
 * The web app authenticates with an Authorization Bearer token and an
 * X-Business-Id header — NOT cookies — so credentials:true is unnecessary
 * (and would force us to echo a single origin). We allow:
 *   - `*` when CORS_ORIGINS is "*" (development only)
 *   - the exact production origins listed in CORS_ORIGINS
 *   - Vercel preview deployments (*.vercel.app) so the web team's PR previews work
 *   - no-origin requests (curl, server-to-server, health checks)
 */
export function buildCorsOptions(env: Env) {
  const allowHeaders = ['Content-Type', 'Authorization', 'X-Business-Id'];

  if (env.CORS_ORIGINS.trim() === '*') {
    return { origin: true, allowedHeaders: allowHeaders, methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS' };
  }

  const allowlist = env.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean);
  const previewRe = /^https:\/\/[a-z0-9-]+\.vercel\.app$/i;

  return {
    origin: (origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => {
      // Non-browser callers (curl, mobile, server-to-server) send no Origin header.
      if (!origin) return cb(null, true);
      if (allowlist.includes(origin) || previewRe.test(origin)) return cb(null, true);
      return cb(null, false); // reject without throwing → clean CORS failure, not a 500
    },
    allowedHeaders: allowHeaders,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    maxAge: 86400, // cache preflight for a day
  };
}

function configureSwagger(app: INestApplication, env: Env) {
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
  SwaggerModule.setup(`${env.API_PREFIX}/docs`, app, document, {
    jsonDocumentUrl: `${env.API_PREFIX}/docs-json`,
    swaggerOptions: { persistAuthorization: true },
  });

  // Export openapi.json to disk only in a writable (non-serverless) dev environment.
  if (env.NODE_ENV !== 'production') {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { writeFileSync } = require('node:fs');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { join } = require('node:path');
      writeFileSync(join(process.cwd(), 'openapi.json'), JSON.stringify(document, null, 2));
    } catch {
      // best-effort — never crash boot
    }
  }

  new Logger('Bootstrap').log(`Swagger docs mounted at /${env.API_PREFIX}/docs`);
}

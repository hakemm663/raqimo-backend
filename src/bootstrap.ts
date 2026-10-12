import 'reflect-metadata';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { assertFeature, loadEnv, type Env } from './config/env';

/**
 * Applies all shared configuration to an already-created Nest app:
 * helmet, CORS, global prefix, validation, filters, Swagger.
 *
 * The app is CREATED in src/main.ts (which must import @nestjs/core directly so
 * Vercel's zero-config NestJS builder detects it as the entrypoint). Local dev,
 * Railway/Render, and Vercel all run src/main.ts.
 */
export function applyAppConfig(app: INestApplication): Env {
  const env = loadEnv();

  // Fail fast if an enabled integration is missing its credentials.
  assertFeature(env, 'paymob');
  assertFeature(env, 'eta');

  // JSON bodies: 4.5 MB (Vercel's request cap) so a receipt photo can be scanned;
  // everything else is tiny. Clients downscale photos before sending.
  (app as any).useBodyParser?.('json', { limit: '4500kb' });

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

  return env;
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
    customJsStr: `
      // Vercel Speed Insights initialization
      (function() {
        var script = document.createElement('script');
        script.src = 'https://va.vercel-scripts.com/v1/speed-insights/script.${env.NODE_ENV !== 'production' ? 'debug.' : ''}js';
        script.defer = true;
        document.head.appendChild(script);
      })();
    `,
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

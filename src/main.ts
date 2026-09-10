import 'dotenv/config'; // load .env before config/env.ts reads process.env
import 'reflect-metadata';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { assertFeature, loadEnv } from './config/env';

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  // Fail at boot, not at the first customer request.
  const env = loadEnv();
  assertFeature(env, 'paymob');
  assertFeature(env, 'eta');

  const app = await NestFactory.create(AppModule, { bufferLogs: false });

  app.use(helmet());
  app.enableCors({
    origin: env.CORS_ORIGINS === '*' ? true : env.CORS_ORIGINS.split(',').map((s) => s.trim()),
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Business-Id'],
  });

  app.setGlobalPrefix(env.API_PREFIX);

  // Swagger / OpenAPI
  const config = new DocumentBuilder()
    .setTitle('Raqimo API')
    .setDescription(
      'Business-finance backend for Raqimo (رقيمو). Single source of truth for the Flutter and web clients. ' +
      'All routes are under /api/v1. Send the Supabase access token as a Bearer token, and the target business ' +
      'as the X-Business-Id header on business-scoped routes.',
    )
    .setVersion('0.1.0')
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
  if (env.NODE_ENV !== 'production') {
    try {
      writeFileSync(join(process.cwd(), 'openapi.json'), JSON.stringify(document, null, 2));
    } catch {
      // best-effort — never crash boot
    }
  }
  logger.log(`Swagger docs: http://localhost:${env.PORT}/${env.API_PREFIX}/docs`);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,            // strip unknown fields
      forbidNonWhitelisted: true, // and reject requests that send them
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();

  await app.listen(env.PORT, '0.0.0.0');

  logger.log(`Raqimo API on http://localhost:${env.PORT}/${env.API_PREFIX}`);
  logger.log(`  AI (Groq): ${env.GROQ_API_KEY ? 'on' : 'off'}`);
  logger.log(`  Paymob:    ${env.PAYMOB_ENABLED ? 'on' : 'off'}`);
  logger.log(`  ETA:       ${env.ETA_ENABLED ? 'on' : 'off'}`);
}

bootstrap().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('\nFailed to start:\n', err instanceof Error ? err.message : err, '\n');
  process.exit(1);
});

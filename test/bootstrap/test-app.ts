/**
 * Boots the REAL production AppModule with the REAL production config pipeline
 * (applyAppConfig), for Wave-2 stack-backed e2e tests. Listens on an ephemeral
 * port and is driven with global fetch.
 *
 * This is the integration entrypoint: every global guard (auth, throttler),
 * the validation pipe, the exception filter, CORS, helmet and the /api/v1 prefix
 * are all wired exactly as in production. Combined with the test-auth JWKS
 * (so SupabaseAuthGuard verifies minted tokens) and a seeded local Supabase
 * (so RLS has real rows), this exercises the full request path.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AddressInfo } from 'node:net';
import { AppModule } from '../../src/app.module';
import { applyAppConfig } from '../../src/bootstrap';
import { loadEnv } from '../../src/config/env';

export interface BootedRealApp {
  app: INestApplication;
  /** Base URL already including the global API prefix, e.g. http://127.0.0.1:PORT/api/v1 */
  api: string;
  origin: string;
  close: () => Promise<void>;
}

export async function bootRealApp(): Promise<BootedRealApp> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication();
  const env = applyAppConfig(app);
  await app.listen(0);

  const addr = app.getHttpServer().address() as AddressInfo;
  const origin = `http://127.0.0.1:${addr.port}`;
  const prefix = loadEnv().API_PREFIX || env.API_PREFIX;

  return {
    app,
    origin,
    api: `${origin}/${prefix}`.replace(/\/+$/, ''),
    close: async () => {
      await app.close();
    },
  };
}

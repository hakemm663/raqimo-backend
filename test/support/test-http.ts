/**
 * Boot helpers for integration tests.
 *
 * No supertest dependency: we start the Nest app on an ephemeral port
 * (`listen(0)`) and drive it with Node's global `fetch`. Returns the base URL
 * and a tidy `close()`.
 */
import { INestApplication, ModuleMetadata } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AddressInfo } from 'node:net';
import { applyAppConfig } from '../../src/bootstrap';
import { AllExceptionsFilter } from '../../src/common/filters/all-exceptions.filter';
import { RequestContextMiddleware } from '../../src/common/http/request-context.middleware';

export interface BootedApp {
  app: INestApplication;
  baseUrl: string;
  close: () => Promise<void>;
}

export interface BootOptions {
  /**
   * When true, run the FULL production config pipeline (helmet, CORS, global
   * prefix, validation, exception filter, swagger) via applyAppConfig — use this
   * to test CORS and anything prefix/validation sensitive.
   * When false (default), apply just the exception filter + request-id
   * middleware so error-envelope and guard tests stay minimal and fast.
   */
  full?: boolean;
}

export async function bootTestApp(
  metadata: ModuleMetadata,
  options: BootOptions = {},
): Promise<BootedApp> {
  const moduleRef = await Test.createTestingModule(metadata).compile();
  const app = moduleRef.createNestApplication();

  if (options.full) {
    applyAppConfig(app);
  } else {
    // Minimal: still give every request an id so the error envelope's
    // `requestId` is populated exactly as in production.
    app.use((req: any, res: any, next: any) => new RequestContextMiddleware().use(req, res, next));
    app.useGlobalFilters(new AllExceptionsFilter());
  }

  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    app,
    baseUrl,
    close: async () => {
      await app.close();
    },
  };
}

/**
 * CORS allow-list behaviour — both the pure policy function (fast, exhaustive)
 * and a live preflight through the fully-configured app.
 *
 * Test env sets CORS_ORIGINS = "https://app.raqmio.com,https://raqmio.com"
 * (see test/setup-e2e.ts).
 */
import { Controller, Get } from '@nestjs/common';
import { Public } from '../../src/common/decorators/public.decorator';
import { buildCorsOptions } from '../../src/bootstrap';
import { loadEnv } from '../../src/config/env';
import { bootTestApp, BootedApp } from '../support/test-http';

type OriginFn = (origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => void;

function decide(fn: OriginFn, origin: string | undefined): Promise<boolean | undefined> {
  return new Promise((resolve) => fn(origin, (_e, allow) => resolve(allow)));
}

describe('buildCorsOptions policy function', () => {
  const opts = buildCorsOptions(loadEnv()) as { origin: OriginFn };

  it('allows an exact allow-listed origin', async () => {
    expect(await decide(opts.origin, 'https://app.raqmio.com')).toBe(true);
    expect(await decide(opts.origin, 'https://raqmio.com')).toBe(true);
  });

  it('allows a Vercel preview origin', async () => {
    expect(await decide(opts.origin, 'https://raqimo-web-git-feat-x.vercel.app')).toBe(true);
  });

  it('allows no-origin callers (curl / mobile / server-to-server)', async () => {
    expect(await decide(opts.origin, undefined)).toBe(true);
  });

  it('rejects an unknown origin', async () => {
    expect(await decide(opts.origin, 'https://evil.com')).toBe(false);
  });

  it('rejects a look-alike that only ends in the preview suffix', async () => {
    // Anchored regex: not just "contains .vercel.app".
    expect(await decide(opts.origin, 'https://foo.vercel.app.attacker.com')).toBe(false);
  });

  it('does not reject by throwing (clean CORS failure, not a 500)', async () => {
    await expect(decide(opts.origin, 'https://evil.com')).resolves.toBe(false);
  });
});

@Controller('cors-probe')
class CorsProbeController {
  @Public() @Get()
  ping() {
    return { ok: true };
  }
}

describe('CORS preflight through the configured app', () => {
  let booted: BootedApp;
  let base: string;

  beforeAll(async () => {
    booted = await bootTestApp({ controllers: [CorsProbeController] }, { full: true });
    base = `${booted.baseUrl}/api/v1/cors-probe`;
  });
  afterAll(async () => booted?.close());

  it('echoes the Origin for an allow-listed origin on preflight', async () => {
    const res = await fetch(base, {
      method: 'OPTIONS',
      headers: { Origin: 'https://app.raqmio.com', 'Access-Control-Request-Method': 'GET' },
    });
    expect(res.headers.get('access-control-allow-origin')).toBe('https://app.raqmio.com');
  });

  it('does NOT send Access-Control-Allow-Origin for a disallowed origin', async () => {
    const res = await fetch(base, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.com', 'Access-Control-Request-Method': 'GET' },
    });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});

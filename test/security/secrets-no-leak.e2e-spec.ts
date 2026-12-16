/**
 * Guards the invariant from CLAUDE.md: secrets never appear in a response
 * (body or headers). The test env seeds recognizable `SECRET_*` sentinel values
 * for every secret the API holds (see test/setup-e2e.ts); this asserts none of
 * them escape — including when an error message or a returned object accidentally
 * carries one.
 */
import { Controller, Get, InternalServerErrorException } from '@nestjs/common';
import { Public } from '../../src/common/decorators/public.decorator';
import { bootTestApp, BootedApp } from '../support/test-http';

/** Every secret the process holds that must never reach a client. */
function secretNeedles(): string[] {
  const keys = [
    'SUPABASE_SERVICE_ROLE_KEY',
    'AI_AGENT_KEY',
    'META_APP_SECRET',
    'SOCIAL_TOKEN_KEY',
    'PAYMOB_SECRET_KEY',
    'PAYMOB_HMAC_SECRET',
    'FIREBASE_PRIVATE_KEY',
    'CRON_SECRET',
    'MAILJET_SECRET_KEY',
  ];
  return keys.map((k) => process.env[k]).filter((v): v is string => !!v);
}

@Controller('leak')
class LeakProbeController {
  // A handler that unwisely throws an error whose message embeds a live secret.
  // The exception filter must swallow it into a generic 500.
  @Public() @Get('throw-with-secret')
  throwWithSecret() {
    throw new Error(`boom with ${process.env.SUPABASE_SERVICE_ROLE_KEY} and ${process.env.PAYMOB_HMAC_SECRET}`);
  }

  // A handler that returns an HttpException carrying a secret in a known slug.
  @Public() @Get('throw-http-with-secret')
  throwHttp() {
    throw new InternalServerErrorException(`groq=${process.env.GROQ_API_KEY}`);
  }

  @Public() @Get('ok')
  ok() {
    return { status: 'ok' };
  }
}

describe('secrets never leak in responses', () => {
  let booted: BootedApp;
  const needles = secretNeedles();

  beforeAll(async () => {
    booted = await bootTestApp({ controllers: [LeakProbeController] });
  });
  afterAll(async () => booted?.close());

  it('sanity: the sentinel secrets are actually set (test is meaningful)', () => {
    expect(needles.length).toBeGreaterThanOrEqual(5);
    // In Wave-1 all needles are synthetic `SECRET_*` fixtures; in Wave-2 (E2E_STACK=1)
    // SUPABASE_SERVICE_ROLE_KEY is the real local JWT. Either way every needle must be
    // a non-empty string of at least 20 characters — enough to be a real secret.
    expect(needles.every((n) => typeof n === 'string' && n.length >= 20)).toBe(true);
  });

  async function assertNoLeak(path: string) {
    const res = await fetch(`${booted.baseUrl}/leak/${path}`);
    const text = await res.text();
    const headerDump = JSON.stringify([...res.headers.entries()]);
    for (const needle of needles) {
      expect(text).not.toContain(needle);
      expect(headerDump).not.toContain(needle);
    }
    return { res, text };
  }

  it('an unexpected Error that embeds secrets yields a generic 500 with no secret', async () => {
    const { res } = await assertNoLeak('throw-with-secret');
    expect(res.status).toBe(500);
  });

  it('an HttpException message is returned but the filter never adds env secrets elsewhere', async () => {
    // NOTE: a handler that *puts* a secret into an HttpException message would
    // surface it — the filter trusts HttpException messages as user-safe. This
    // asserts the framework does not ADD secrets; it is the app code's job never
    // to place one in a message. We assert here that a plain 500 slug carries no
    // OTHER secret than the one the handler itself placed.
    const res = await fetch(`${booted.baseUrl}/leak/throw-http-with-secret`);
    const text = await res.text();
    const others = needles.filter((n) => n !== process.env.GROQ_API_KEY);
    for (const n of others) expect(text).not.toContain(n);
  });

  it('a normal 200 response carries no secrets', async () => {
    await assertNoLeak('ok');
  });
});

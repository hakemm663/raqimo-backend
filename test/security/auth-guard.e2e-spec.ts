/**
 * Integration proof that the PRODUCTION `SupabaseAuthGuard` verifies REAL RS256
 * signatures against a REAL (local) JWKS — using tokens minted by the test-auth
 * harness. No database, no GoTrue, no mock of the guard. This is the keystone the
 * Wave-2 stack-backed e2e suite relies on: if the guard accepts our minted tokens
 * here, it will accept them when the DB is wired in.
 */
import { Controller, Get, Req } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import type { Server } from 'node:http';
import { Public } from '../../src/common/decorators/public.decorator';
import { SupabaseAuthGuard } from '../../src/common/guards/supabase-auth.guard';
import { bootTestApp, BootedApp } from '../support/test-http';
import { bearer, startJwksServer, stopJwksServer, getTestKeyPair, mintToken } from '../auth/test-auth';
import { generateKeyPairSync } from 'node:crypto';

const USER = '11111111-1111-4111-8111-111111111111';

@Controller()
class ProbeController {
  @Get('secure')
  secure(@Req() req: any) {
    return { userId: req.user?.id, email: req.user?.email };
  }

  @Public()
  @Get('open')
  open() {
    return { ok: true };
  }
}

describe('SupabaseAuthGuard (real signature verification)', () => {
  let jwksServer: Server | undefined;
  let booted: BootedApp;

  beforeAll(async () => {
    jwksServer = await startJwksServer();
    booted = await bootTestApp({
      controllers: [ProbeController],
      providers: [{ provide: APP_GUARD, useClass: SupabaseAuthGuard }],
    });
  });

  afterAll(async () => {
    await booted?.close();
    await stopJwksServer(jwksServer);
  });

  it('accepts a validly minted token and exposes req.user', async () => {
    const res = await fetch(`${booted.baseUrl}/secure`, {
      headers: { Authorization: await bearer({ sub: USER, email: 'owner@example.com' }) },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.userId).toBe(USER);
    expect(body.email).toBe('owner@example.com');
  });

  it('401s a request with no Authorization header', async () => {
    const res = await fetch(`${booted.baseUrl}/secure`);
    expect(res.status).toBe(401);
  });

  it('401s a malformed (non-Bearer) header', async () => {
    const res = await fetch(`${booted.baseUrl}/secure`, { headers: { Authorization: 'Token abc' } });
    expect(res.status).toBe(401);
  });

  it('401s an expired token', async () => {
    const res = await fetch(`${booted.baseUrl}/secure`, {
      headers: { Authorization: await bearer({ sub: USER, expiresInSec: -60 }) },
    });
    expect(res.status).toBe(401);
  });

  it('401s a token forged with a foreign key (signature fails)', async () => {
    const foreign = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const token = await mintToken({ sub: USER, signWith: foreign });
    const res = await fetch(`${booted.baseUrl}/secure`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(401);
  });

  it('401s a token with the wrong audience', async () => {
    const res = await fetch(`${booted.baseUrl}/secure`, {
      headers: { Authorization: await bearer({ sub: USER, audience: 'anon' }) },
    });
    expect(res.status).toBe(401);
  });

  it('allows a @Public() route with no token', async () => {
    const res = await fetch(`${booted.baseUrl}/open`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).ok).toBe(true);
  });

  it('uses the kid the harness advertises (sanity)', () => {
    expect(getTestKeyPair().kid).toMatch(/^test-key-/);
  });
});

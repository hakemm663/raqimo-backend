/**
 * Proves the test-auth primitives in isolation — NO database, NO Nest app.
 *
 * If these pass, the keypair → JWKS → mint → verify chain is sound, which is the
 * foundation the Wave-2 stack-backed e2e suite (and the auth-guard integration
 * test) stand on. Runs now.
 *
 * Updated in Wave-2 (Task 1): removed `getTestKeyPair()` (was random per-process).
 * The static keypair is now loaded from `test/auth/test-keys.json`; assertions
 * use `getPublicJwk()` and `TEST_KID` directly.
 */
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, errors as joseErrors } from 'jose';
import { generateKeyPairSync } from 'node:crypto';
import type { Server } from 'node:http';
import {
  TEST_KID,
  getPublicJwk,
  getJwks,
  mintToken,
  bearer,
  startJwksServer,
  stopJwksServer,
} from './test-auth';
import { TEST_AUDIENCE, TEST_JWKS_URL } from './test-config';

const USER = '11111111-1111-4111-8111-111111111111';

describe('test-auth: static keypair', () => {
  it('exposes a static kid (raqimo-test-key-v1)', () => {
    expect(TEST_KID).toBe('raqimo-test-key-v1');
  });

  it('exposes a signed-use RS256 public JWK with the static kid', async () => {
    const jwk = await getPublicJwk();
    expect(jwk.kty).toBe('RSA');
    expect(jwk.alg).toBe('RS256');
    expect(jwk.use).toBe('sig');
    expect(jwk.kid).toBe(TEST_KID);
    expect(jwk.n).toBeTruthy();
    expect(jwk.e).toBeTruthy();
    // The private exponent must NEVER appear in the published JWK.
    expect((jwk as unknown as Record<string, unknown>).d).toBeUndefined();
  });

  it('getPublicJwk() returns the same object on repeated calls (loaded once)', async () => {
    const a = await getPublicJwk();
    const b = await getPublicJwk();
    expect(a).toBe(b);
  });

  it('getJwks() wraps the key in a { keys: [...] } document', async () => {
    const jwks = await getJwks();
    expect(Array.isArray(jwks.keys)).toBe(true);
    expect(jwks.keys).toHaveLength(1);
  });
});

describe('test-auth: mintToken verifies against the local JWKS', () => {
  it('a minted token verifies with the published key set', async () => {
    const jwks = createLocalJWKSet(await getJwks());
    const token = await mintToken({ sub: USER, email: 'a@example.com' });
    const { payload, protectedHeader } = await jwtVerify(token, jwks, { audience: TEST_AUDIENCE });
    expect(protectedHeader.alg).toBe('RS256');
    expect(protectedHeader.kid).toBe(TEST_KID);
    expect(payload.sub).toBe(USER);
    expect(payload.email).toBe('a@example.com');
    expect(payload.aud).toBe(TEST_AUDIENCE);
    expect(payload.role).toBe('authenticated');
  });

  it('bearer() returns a Bearer-prefixed header value', async () => {
    const h = await bearer({ sub: USER });
    expect(h.startsWith('Bearer ')).toBe(true);
  });

  it('rejects a token signed by a DIFFERENT key (forgery)', async () => {
    const jwks = createLocalJWKSet(await getJwks());
    const foreign = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const token = await mintToken({ sub: USER, signWith: foreign });
    await expect(jwtVerify(token, jwks, { audience: TEST_AUDIENCE })).rejects.toBeInstanceOf(
      joseErrors.JWSSignatureVerificationFailed,
    );
  });

  it('rejects an expired token', async () => {
    const jwks = createLocalJWKSet(await getJwks());
    const token = await mintToken({ sub: USER, expiresInSec: -60 });
    await expect(jwtVerify(token, jwks, { audience: TEST_AUDIENCE })).rejects.toBeInstanceOf(
      joseErrors.JWTExpired,
    );
  });

  it('rejects a wrong-audience token', async () => {
    const jwks = createLocalJWKSet(await getJwks());
    const token = await mintToken({ sub: USER, audience: 'anon' });
    await expect(jwtVerify(token, jwks, { audience: TEST_AUDIENCE })).rejects.toBeInstanceOf(
      joseErrors.JWTClaimValidationFailed,
    );
  });
});

describe('test-auth: JWKS HTTP server (what the guard actually fetches)', () => {
  let server: Server | undefined;

  beforeAll(async () => {
    server = await startJwksServer();
  });
  afterAll(async () => {
    await stopJwksServer(server);
  });

  it('serves the JWKS over HTTP and a remote JWKS fetch verifies a minted token', async () => {
    // This mirrors SupabaseAuthGuard: createRemoteJWKSet(new URL(SUPABASE_JWKS_URL)).
    const remote = createRemoteJWKSet(new URL(TEST_JWKS_URL));
    const token = await mintToken({ sub: USER });
    const { payload } = await jwtVerify(token, remote, { audience: TEST_AUDIENCE });
    expect(payload.sub).toBe(USER);
  });

  it('404s a non-JWKS path', async () => {
    const res = await fetch(`http://127.0.0.1:${new URL(TEST_JWKS_URL).port}/nope`);
    expect(res.status).toBe(404);
  });
});

/**
 * TEST AUTH module.
 *
 * Mints real RS256 JWTs from a generated test RSA keypair and serves a matching
 * local JWKS, so the production `SupabaseAuthGuard` verifies REAL signatures
 * against a REAL (but local) JWKS endpoint — no GoTrue, no network to Supabase,
 * no mocking of the guard. This keeps auth genuine in tests while removing the
 * external dependency.
 *
 * How the guard finds us: `src/config/env.ts` reads SUPABASE_JWKS_URL at import
 * time; `test/setup-e2e.ts` sets it to `TEST_JWKS_URL` (a 127.0.0.1 port) before
 * anything imports env. `startJwksServer()` then binds that exact port and
 * serves the public JWK derived from the same keypair used to sign tokens.
 *
 * The keypair is generated ONCE per process (module singleton) so every token
 * minted in a run verifies against the one served JWKS.
 */
import { createServer, Server } from 'node:http';
import { generateKeyPairSync, type KeyObject, randomUUID } from 'node:crypto';
import { SignJWT, exportJWK, type JWK } from 'jose';
import { TEST_JWKS_PORT, TEST_JWKS_PATH, TEST_ISSUER, TEST_AUDIENCE } from './test-config';

export interface TestKeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  kid: string;
}

let _keys: TestKeyPair | null = null;

/** The RSA keypair for this test process (generated once, reused everywhere). */
export function getTestKeyPair(): TestKeyPair {
  if (!_keys) {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    _keys = { privateKey, publicKey, kid: 'test-key-' + randomUUID().slice(0, 8) };
  }
  return _keys;
}

/** The public half as a signed-use RS256 JWK (what the JWKS server exposes). */
export async function getPublicJwk(): Promise<JWK> {
  const { publicKey, kid } = getTestKeyPair();
  const jwk = await exportJWK(publicKey);
  return { ...jwk, kid, alg: 'RS256', use: 'sig' };
}

/** The full JWKS document `{ keys: [...] }` the guard's JWKS fetch expects. */
export async function getJwks(): Promise<{ keys: JWK[] }> {
  return { keys: [await getPublicJwk()] };
}

export interface MintOptions {
  /** Supabase user id (the token `sub`). Must match a seeded auth user for RLS. */
  sub: string;
  email?: string;
  /** Default: "authenticated" — the guard requires exactly this. */
  audience?: string;
  /** Seconds until expiry. Default 3600. Use a negative value to mint an expired token. */
  expiresInSec?: number;
  /** Supabase role claim embedded in real tokens. */
  role?: string;
  /** Override the signing key (to simulate a wrong-issuer / forged token). */
  signWith?: KeyObject;
  /** Override the kid in the header (to simulate an unknown key id). */
  kid?: string;
}

/** Mint an RS256 JWT signed by the test private key (or an override). */
export async function mintToken(opts: MintOptions): Promise<string> {
  const { privateKey, kid } = getTestKeyPair();
  const now = Math.floor(Date.now() / 1000);
  const exp = now + (opts.expiresInSec ?? 3600);

  return new SignJWT({
    email: opts.email,
    role: opts.role ?? 'authenticated',
  })
    .setProtectedHeader({ alg: 'RS256', kid: opts.kid ?? kid, typ: 'JWT' })
    .setSubject(opts.sub)
    .setIssuer(TEST_ISSUER)
    .setAudience(opts.audience ?? TEST_AUDIENCE)
    .setIssuedAt(now)
    .setExpirationTime(exp)
    .sign(opts.signWith ?? privateKey);
}

/** Convenience: an `Authorization: Bearer …` header value for a minted token. */
export async function bearer(opts: MintOptions): Promise<string> {
  return `Bearer ${await mintToken(opts)}`;
}

/**
 * Start the local JWKS HTTP server on the fixed test port. Serves the JWKS JSON
 * at TEST_JWKS_PATH (and, leniently, any path) so the guard's remote JWKS fetch
 * succeeds. Returns the server; call `stopJwksServer()` (or server.close()) in
 * afterAll.
 */
export async function startJwksServer(port = TEST_JWKS_PORT): Promise<Server> {
  const jwks = await getJwks();
  const body = JSON.stringify(jwks);

  const server = createServer((req, res) => {
    // Serve the JWKS for the well-known path; 404 anything else to stay honest.
    if (req.url && req.url.startsWith(TEST_JWKS_PATH)) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not_found"}');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  return server;
}

export async function stopJwksServer(server: Server | undefined): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

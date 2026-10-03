/**
 * TEST AUTH module.
 *
 * Mints real RS256 JWTs from a STATIC committed test RSA keypair and serves a
 * matching local JWKS, so the production `SupabaseAuthGuard` verifies REAL
 * signatures against a REAL (but local) JWKS endpoint — no GoTrue, no network
 * to Supabase, no mocking of the guard. This keeps auth genuine in tests while
 * removing the external dependency.
 *
 * WHY STATIC KEYPAIR (Task 1 — Wave-2 JWT fix):
 * A random per-process keypair means the Nest guard accepts the tokens (via our
 * mock JWKS) but local PostgREST does NOT — PostgREST is configured by the
 * Supabase CLI from `supabase/config.toml` → `signing_keys_path` → a fixed
 * public key. Using the SAME static key for both ensures PostgREST and the Nest
 * guard both accept the minted tokens, so `forUser(jwt)` DB calls resolve real
 * RLS rows instead of 403-ing every query.
 *
 * KEY FILE: `test/auth/test-keys.json` (committed, test-only, clearly labelled,
 * NO connection to production). The SAME private-key half is in
 * `supabase/test-signing-keys.json` for the Supabase CLI.
 *
 * How the guard finds us: `src/config/env.ts` reads SUPABASE_JWKS_URL at import
 * time; `test/setup-e2e.ts` sets it to `TEST_JWKS_URL` (a 127.0.0.1 port)
 * before anything imports env. `startJwksServer()` then binds that exact port
 * and serves the public JWK from the static keypair.
 *
 * The static `sub` in minted tokens matches a seeded `auth.users.id`, so
 * Postgres RLS answers exactly as it would for that signed-in user.
 */
import { createServer, Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { importJWK, SignJWT, exportJWK, type JWK } from 'jose';
import { TEST_JWKS_PORT, TEST_JWKS_PATH, TEST_ISSUER, TEST_AUDIENCE } from './test-config';

// ── Static keypair (loaded once) ─────────────────────────────────────────────

interface TestKeyFile {
  _comment: string;
  private_jwk: JWK;
  public_jwk: JWK;
}

const TEST_KEYS_PATH = resolve(__dirname, 'test-keys.json');

let _privateKey: ReturnType<typeof importJWK> extends Promise<infer T> ? T : never;
let _publicJwk: JWK;

async function loadKeys(): Promise<void> {
  if (_privateKey) return;
  const data = JSON.parse(readFileSync(TEST_KEYS_PATH, 'utf-8')) as TestKeyFile;
  _privateKey = await importJWK(data.private_jwk, 'RS256');
  _publicJwk = data.public_jwk;
}

/** The static kid shared by both the JWKS server and the token header. */
export const TEST_KID = 'raqimo-test-key-v1';

/** The public half as the signed-use RS256 JWK (what the JWKS server exposes). */
export async function getPublicJwk(): Promise<JWK> {
  await loadKeys();
  return _publicJwk;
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
  signWith?: Parameters<SignJWT['sign']>[0];
  /** Override the kid in the header (to simulate an unknown key id). */
  kid?: string;
}

/** Mint an RS256 JWT signed by the static test private key (or an override). */
export async function mintToken(opts: MintOptions): Promise<string> {
  await loadKeys();
  const now = Math.floor(Date.now() / 1000);
  const exp = now + (opts.expiresInSec ?? 3600);

  return new SignJWT({
    email: opts.email,
    role: opts.role ?? 'authenticated',
  })
    .setProtectedHeader({ alg: 'RS256', kid: opts.kid ?? TEST_KID, typ: 'JWT' })
    .setSubject(opts.sub)
    .setIssuer(TEST_ISSUER)
    .setAudience(opts.audience ?? TEST_AUDIENCE)
    .setIssuedAt(now)
    .setExpirationTime(exp)
    .sign(opts.signWith ?? _privateKey);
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

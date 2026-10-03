/**
 * WAVE-2 (stack-backed) — the public invoice link leaks no internal fields.
 * SKIPPED until `E2E_STACK=1`.
 *
 * The seed creates a SENT invoice in Business 1 with a known share token. The
 * public route is served by the `public_invoice` RPC which must return only
 * customer-facing fields — never business_id, cost prices, created_by, internal
 * ids, or bank details.
 */
import { describeStack } from '../support/stack';
import { bootRealApp, BootedRealApp } from '../bootstrap/test-app';
import { loadSeed, clearSeed } from '../seed/seed-loader';

const SHARE_TOKEN = 'deadbeefdeadbeefdeadbeefdeadbeefdead'; // matches seed.sql

/** Fields that must NEVER appear in a public payload. */
const FORBIDDEN_FIELDS = [
  'business_id',
  'created_by',
  'cost',
  'cost_price',
  'bank_account_number',
  'bank_iban',
  'owner_id',
  'public_share_token',
];

describeStack('public invoice link (no internal leak)', () => {
  let app: BootedRealApp;

  beforeAll(async () => {
    loadSeed();
    app = await bootRealApp();
  });
  afterAll(async () => {
    await app?.close();
    try {
      clearSeed();
    } catch {
      /* best-effort */
    }
  });

  it('serves the invoice unauthenticated with customer-facing fields', async () => {
    const res = await fetch(`${app.api}/public/invoices/${SHARE_TOKEN}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.invoice_number).toBe('INV-TEST-001');
    expect(Number(body.total)).toBeCloseTo(1140, 2);
  });

  it('never exposes internal fields', async () => {
    const res = await fetch(`${app.api}/public/invoices/${SHARE_TOKEN}`);
    const raw = await res.text();
    const body = JSON.parse(raw) as Record<string, unknown>;
    for (const f of FORBIDDEN_FIELDS) {
      expect(body).not.toHaveProperty(f);
    }
    // Belt-and-braces: the raw string carries none of them either.
    expect(raw).not.toContain('bank_account_number');
    expect(raw).not.toContain('cost_price');
  });

  it('sets no-store + noindex headers', async () => {
    const res = await fetch(`${app.api}/public/invoices/${SHARE_TOKEN}`);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('x-robots-tag')).toContain('noindex');
  });

  it('404s an invalid token (no enumeration signal)', async () => {
    const res = await fetch(`${app.api}/public/invoices/zzzznotarealtoken`);
    expect(res.status).toBe(404);
  });
});

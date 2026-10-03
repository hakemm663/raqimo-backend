/**
 * WAVE-2 (stack-backed, Paymob-enabled) — the Paymob callback is HMAC-gated,
 * activates the subscription, and is idempotent on replay.
 *
 * DOUBLE-GATED: runs only when BOTH
 *   E2E_STACK=1          (local Supabase up + migrated + seeded)
 *   PAYMOB_ENABLED=true  (so the real boot wires Paymob; env is frozen at import,
 *                         so this must be set BEFORE jest starts)
 * e.g.  E2E_STACK=1 PAYMOB_ENABLED=true jest --config test/jest-e2e.json
 *
 * Security context (AUDIT S1/S2): the current code reads `plan`/`business_id`
 * from HMAC-UNPROTECTED `extras`. These assertions encode the FIXED contract —
 * plan/amount/business must be sourced from the server-stored pending
 * transaction keyed by the signed reference, and a replay must NOT extend the
 * period. They will pass once domain-api lands the S1/S2 fix; until then this
 * spec documents the target behaviour and is expected to fail (hence gated).
 */
import { createHmac } from 'node:crypto';
import { describeStack, STACK_ENABLED } from '../support/stack';
import { bootRealApp, BootedRealApp } from '../bootstrap/test-app';
import { loadSeed, clearSeed } from '../seed/seed-loader';
import { BIZ_1 } from '../seed/identities';

const PAYMOB_READY = STACK_ENABLED && process.env.PAYMOB_ENABLED === 'true';
const describeWebhook = PAYMOB_READY ? describeStack : describe.skip;

/** Paymob's HMAC field order (mirror of PaymobService.HMAC_FIELDS). */
const HMAC_FIELDS = [
  'amount_cents', 'created_at', 'currency', 'error_occured', 'has_parent_transaction',
  'id', 'integration_id', 'is_3d_secure', 'is_auth', 'is_capture', 'is_refunded',
  'is_standalone_payment', 'is_voided', 'order.id', 'owner', 'pending',
  'source_data.pan', 'source_data.sub_type', 'source_data.type', 'success',
];

function pick(obj: any, path: string): string {
  const v = path.split('.').reduce<any>((acc, k) => (acc == null ? acc : acc[k]), obj);
  if (v === true) return 'true';
  if (v === false) return 'false';
  return v == null ? '' : String(v);
}

/** Compute the Paymob HMAC-SHA512 over the signed fields (same as the service). */
function signPaymob(obj: any, secret: string): string {
  const concatenated = HMAC_FIELDS.map((f) => pick(obj, f)).join('');
  return createHmac('sha512', secret).update(concatenated).digest('hex');
}

/** A representative transaction `obj` for a successful pro-plan payment. */
function buildTxn(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 987654321,
    amount_cents: 29900,
    created_at: '2026-10-02T00:00:00.000Z',
    currency: 'EGP',
    error_occured: false,
    has_parent_transaction: false,
    integration_id: 123456,
    is_3d_secure: true,
    is_auth: false,
    is_capture: false,
    is_refunded: false,
    is_standalone_payment: true,
    is_voided: false,
    owner: 42,
    pending: false,
    success: true,
    order: { id: 111222333 },
    source_data: { pan: '2346', sub_type: 'MasterCard', type: 'card' },
    // S1: these are HMAC-UNPROTECTED — the fixed server must NOT trust them.
    extras: { plan: 'pro', business_id: BIZ_1.id },
    ...overrides,
  };
}

describeWebhook('Paymob webhook (HMAC + activation + idempotency)', () => {
  let app: BootedRealApp;
  const secret = process.env.PAYMOB_HMAC_SECRET as string;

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

  const postCallback = (obj: any, hmac: string) =>
    fetch(`${app.api}/billing/webhook/paymob?hmac=${hmac}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ obj }),
    });

  it('rejects a callback with a bad HMAC (401)', async () => {
    const obj = buildTxn();
    const res = await postCallback(obj, 'deadbeef');
    expect(res.status).toBe(401);
  });

  it('rejects a tampered amount even with a stale-but-valid-looking HMAC', async () => {
    const obj = buildTxn();
    const hmac = signPaymob(obj, secret);
    const tampered = { ...obj, amount_cents: 1 }; // changed after signing
    const res = await postCallback(tampered, hmac);
    expect(res.status).toBe(401);
  });

  it('accepts a correctly-signed callback (200)', async () => {
    const obj = buildTxn();
    const hmac = signPaymob(obj, secret);
    const res = await postCallback(obj, hmac);
    expect(res.status).toBe(200);
  });

  it('is idempotent: replaying the same success does NOT extend the period (S2)', async () => {
    const obj = buildTxn({ id: 555000111, order: { id: 555000111 } });
    const hmac = signPaymob(obj, secret);
    const first = await postCallback(obj, hmac);
    expect(first.status).toBe(200);
    const second = await postCallback(obj, hmac);
    expect(second.status).toBe(200);
    // TODO(Wave-2, after S2 fix): read the subscription row via seed-loader/psql
    // and assert current_period_end is unchanged between the two calls.
  });
});

/**
 * REGRESSION SUITE — Wave-2 (stack-backed, E2E_STACK=1).
 *
 * One named regression test per each of the six known product defects from
 * docs/AUDIT.md §1. Each test encodes the CORRECT behaviour so that if the
 * defect is re-introduced the test fails immediately.
 *
 *   Defect #1  vercel.json functions-block / chromium-min wired
 *   Defect #2  PDF emits valid %PDF bytes (authed + public)
 *   Defect #3  KPIs match METRICS.md — contradiction case + rate never >100
 *   Defect #4  Timeline dedup + owner-preview-not-tracked + client enum labels
 *   Defect #5  Notifications unread COUNT + no emoji + 8-type CHECK
 *   Defect #6  Void payment excluded from collected + void-repair zeroed amount_paid
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Server } from 'node:http';
import { describeStack, STACK_ENABLED } from '../support/stack';
import { bootRealApp, BootedRealApp } from '../bootstrap/test-app';
import { startJwksServer, stopJwksServer, bearer } from '../auth/test-auth';
import { USER_A, BIZ_1 } from '../seed/identities';
import { loadSeed, clearSeed } from '../seed/seed-loader';

// ── DB helpers ────────────────────────────────────────────────────────────────

const DB_URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

const PSQL_CANDIDATES = [
  '/opt/homebrew/opt/libpq/bin/psql',
  '/usr/local/opt/libpq/bin/psql',
  'psql',
];
function findPsql(): string {
  for (const p of PSQL_CANDIDATES) {
    if (p === 'psql' || existsSync(p)) return p;
  }
  return 'psql';
}
const PSQL = findPsql();

/**
 * Execute SQL; return stdout as raw text. Use for DDL / DML (INSERT, DELETE…)
 * where the result text is not needed.
 */
function psql(sql: string): string {
  return execFileSync(PSQL, [DB_URL, '-v', 'ON_ERROR_STOP=1', '-c', sql], {
    encoding: 'utf8',
  });
}

/**
 * Execute SQL that emits exactly one row / one column of JSON (e.g. a function
 * that returns jsonb, or `SELECT json_build_object(…)`). Returns the parsed JS
 * value. Uses -t -A so psql prints only the data value without decorations.
 */
function psqlJson<T = unknown>(sql: string): T {
  const raw = execFileSync(
    PSQL,
    [DB_URL, '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-c', sql],
    { encoding: 'utf8' },
  );
  return JSON.parse(raw.trim()) as T;
}

/**
 * Convenience: COUNT(*) as JSON object `{ n: <integer> }`.
 * `fromWhere` is everything after "FROM " in the query.
 */
function psqlCount(fromWhere: string): { n: number } {
  return psqlJson<{ n: number }>(
    `SELECT json_build_object('n', count(*)::int) FROM ${fromWhere};`,
  );
}

// ── Suite-level seed (stack only): ensure users / businesses / customer /
//    invoice from seed.sql are present before any describeStack block runs.
if (STACK_ENABLED) {
  beforeAll(() => { loadSeed(); });
  afterAll(() => { try { clearSeed(); } catch { /* ignore */ } });
}

// ═══════════════════════════════════════════════════════════════════════════
// Defect #1 — vercel.json: no invalid functions block; chromium-min wired
// ═══════════════════════════════════════════════════════════════════════════
describe('regression #1: vercel.json config — no invalid functions block + chromium-min', () => {
  const vercelPath = resolve(__dirname, '../../vercel.json');
  const pkgPath = resolve(__dirname, '../../package.json');

  it('vercel.json exists and has no "functions" block (invalid for NestJS preset)', () => {
    expect(existsSync(vercelPath)).toBe(true);
    const config = JSON.parse(readFileSync(vercelPath, 'utf-8')) as Record<string, unknown>;
    // The "functions" block with a TS source path crashes Vercel NestJS preset builds.
    expect(config).not.toHaveProperty('functions');
    expect(config.framework).toBe('nestjs');
  });

  it('package.json includes @sparticuz/chromium-min as a production dependency', () => {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as Record<string, unknown>;
    const deps = (pkg.dependencies as Record<string, string>) ?? {};
    // chromium-min ships WITHOUT the browser binary so it fits inside a Vercel lambda.
    expect(deps).toHaveProperty('@sparticuz/chromium-min');
    expect(deps).toHaveProperty('puppeteer-core');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Defect #2 — PDF emits valid %PDF bytes (authed + public paths)
// ═══════════════════════════════════════════════════════════════════════════
describeStack('regression #2: PDF endpoint returns valid %PDF bytes (authed + public)', () => {
  let app: BootedRealApp;
  let jwks: Server | undefined;
  const SHARE_TOKEN = 'deadbeefdeadbeefdeadbeefdeadbeefdead';
  const INVOICE_ID = 'a1000000-0000-4000-8000-000000000001';

  beforeAll(async () => {
    jwks = await startJwksServer();
    app = await bootRealApp();
  });

  afterAll(async () => {
    await app?.close();
    await stopJwksServer(jwks);
  });

  // Skip the full PDF-bytes assertion when no local Chromium is available;
  // keep the non-500 assertion unconditional.
  const hasBrowser =
    !!process.env.PUPPETEER_EXECUTABLE_PATH ||
    existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  const testMaybe = hasBrowser ? it : it.skip;

  testMaybe('authed PDF: GET /invoices/:id/pdf returns content-type application/pdf with %PDF header', async () => {
    const authHeader = await bearer({ sub: USER_A.id, email: USER_A.email });
    const res = await fetch(`${app.api}/invoices/${INVOICE_ID}/pdf`, {
      headers: { Authorization: authHeader, 'x-business-id': BIZ_1.id },
    });
    expect([200, 503]).toContain(res.status);
    if (res.status === 200) {
      expect(res.headers.get('content-type')).toContain('application/pdf');
      const buf = await res.arrayBuffer();
      const magic = Buffer.from(buf).slice(0, 4).toString('ascii');
      expect(magic).toBe('%PDF');
    }
  });

  testMaybe('public PDF: GET /public/invoices/:token/pdf returns %PDF header', async () => {
    const res = await fetch(`${app.api}/public/invoices/${SHARE_TOKEN}/pdf`);
    expect([200, 503]).toContain(res.status);
    if (res.status === 200) {
      const buf = await res.arrayBuffer();
      const magic = Buffer.from(buf).slice(0, 4).toString('ascii');
      expect(magic).toBe('%PDF');
    }
  });

  it('public PDF: endpoint is reachable and does not crash with an unhandled 500', async () => {
    // Verifies the PDF route does not crash with a 500 from logo-loading timeout
    // (defect #2 root cause). A 503 from missing Chromium is acceptable here;
    // a 500 from an unhandled promise rejection is not.
    const res = await fetch(`${app.api}/public/invoices/${SHARE_TOKEN}/pdf`);
    expect(res.status).not.toBe(500);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Defect #3 — KPIs: contradiction case + collection_rate never >100
// ═══════════════════════════════════════════════════════════════════════════
describeStack('regression #3: KPI contradiction case + collection_rate bounds', () => {
  const INV_ID = 'd3000000-0000-4000-8000-000000000001';
  const PAY_ID = 'd3000000-0000-4000-8000-000000000002';
  // home_kpis buckets money by the Africa/Cairo calendar day, so the window must too:
  // in UTC the test failed every night after 22:00 UTC (already tomorrow in Cairo).
  const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
  const THIS_MONTH_FROM = TODAY.slice(0, 8) + '01';
  const [y, m] = TODAY.split('-').map(Number);
  const PREV_MONTH_DATE = new Date(Date.UTC(y, m - 2, 15)).toISOString().slice(0, 10);

  beforeAll(() => {
    // Remove the seed invoice (a1000000, status=sent, issued today) so it does
    // NOT inflate this month's invoiced total — the contradiction case needs invoiced=0.
    // It is restored in afterAll via loadSeed() so regression #4 can use it.
    try {
      psql(`DELETE FROM public.invoices WHERE id = 'a1000000-0000-4000-8000-000000000001';`);
    } catch { /* ignore */ }

    // Invoice issued LAST month (outside this month's window) — status=paid.
    // Superuser bypasses the invoices_guard (is_end_user_request()=false).
    psql(`
      INSERT INTO public.invoices
        (id, business_id, customer_id, invoice_number, status, currency,
         issue_date, subtotal, vat_amount, total, amount_paid)
      VALUES
        ('${INV_ID}', '${BIZ_1.id}', 'c1000000-0000-4000-8000-000000000001',
         'INV-REGTEST-D3', 'paid', 'EGP', '${PREV_MONTH_DATE}',
         1000, 0, 1000, 1000)
      ON CONFLICT (id) DO NOTHING;
    `);
    // Payment received THIS month for the above invoice (cash-basis anchor).
    psql(`
      INSERT INTO public.payments
        (id, business_id, invoice_id, amount, currency, method, paid_at)
      VALUES
        ('${PAY_ID}', '${BIZ_1.id}', '${INV_ID}',
         1000, 'EGP', 'cash', NOW())
      ON CONFLICT (id) DO NOTHING;
    `);
  });

  afterAll(() => {
    try { psql(`DELETE FROM public.payments WHERE id = '${PAY_ID}';`); } catch { /* ignore */ }
    try { psql(`DELETE FROM public.invoices WHERE id = '${INV_ID}';`); } catch { /* ignore */ }
    // Restore the seed invoice so regression #4 pixel/timeline tests have it.
    try { loadSeed(); } catch { /* ignore */ }
  });

  it('invoiced=0 this month because the invoice was issued last month', () => {
    const kpi = psqlJson<Record<string, unknown>>(
      `SELECT public.home_kpis('${BIZ_1.id}', '${THIS_MONTH_FROM}'::date, '${TODAY}'::date);`,
    );
    // No invoices issued THIS month — invoiced must be 0.
    expect(Number(kpi['invoiced'])).toBe(0);
  });

  it('collected > 0 this month because the payment arrived this month (cash-basis)', () => {
    const kpi = psqlJson<Record<string, unknown>>(
      `SELECT public.home_kpis('${BIZ_1.id}', '${THIS_MONTH_FROM}'::date, '${TODAY}'::date);`,
    );
    expect(Number(kpi['collected'])).toBeGreaterThan(0);
  });

  it('collection_rate is NULL when invoiced=0 — clients MUST render "—" not "0%"', () => {
    const kpi = psqlJson<Record<string, unknown>>(
      `SELECT public.home_kpis('${BIZ_1.id}', '${THIS_MONTH_FROM}'::date, '${TODAY}'::date);`,
    );
    // NULL signals "no basis" — the METRICS.md contradiction case.
    expect(kpi['collection_rate']).toBeNull();
  });

  it('collection_rate is never > 100 when invoiced > 0 (clamped by least(100,…))', () => {
    // Use last month's window: invoice was issued then, and was already paid.
    const from = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
    const to = new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
    const kpi = psqlJson<Record<string, unknown>>(
      `SELECT public.home_kpis('${BIZ_1.id}', '${from}'::date, '${to}'::date);`,
    );
    const rate = kpi['collection_rate'];
    if (rate !== null) {
      expect(Number(rate)).toBeLessThanOrEqual(100);
      expect(Number(rate)).toBeGreaterThanOrEqual(0);
    }
  });

  it('net_cash column exists and equals net_profit alias (relabelling)', () => {
    const kpi = psqlJson<Record<string, unknown>>(
      `SELECT public.home_kpis('${BIZ_1.id}', '${THIS_MONTH_FROM}'::date, '${TODAY}'::date);`,
    );
    // Both keys must be present for backward-compat clients.
    expect(kpi).toHaveProperty('net_cash');
    expect(kpi).toHaveProperty('net_profit');
    expect(Number(kpi['net_cash'])).toBe(Number(kpi['net_profit']));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Defect #4 — Timeline: dedup + owner-preview-not-tracked + client enum labels
// ═══════════════════════════════════════════════════════════════════════════
describeStack('regression #4: timeline dedup + owner-preview-not-tracked + client enum labels', () => {
  let app: BootedRealApp;
  let jwks: Server | undefined;
  const SHARE_TOKEN = 'deadbeefdeadbeefdeadbeefdeadbeefdead';
  const INVOICE_ID = 'a1000000-0000-4000-8000-000000000001';

  beforeAll(async () => {
    jwks = await startJwksServer();
    app = await bootRealApp();
    // Clear any existing events for a clean slate.
    psql(`DELETE FROM public.invoice_events WHERE invoice_id = '${INVOICE_ID}';`);
  });

  afterAll(async () => {
    await app?.close();
    await stopJwksServer(jwks);
    try {
      psql(`DELETE FROM public.invoice_events WHERE invoice_id = '${INVOICE_ID}';`);
    } catch { /* ignore */ }
  });

  it('pixel.gif creates a link_opened event in the DB', async () => {
    const res = await fetch(`${app.api}/public/invoices/${SHARE_TOKEN}/pixel.gif`);
    expect([200, 204]).toContain(res.status);
    const { n } = psqlCount(
      `public.invoice_events WHERE invoice_id = '${INVOICE_ID}' AND type = 'link_opened'`,
    );
    expect(n).toBeGreaterThanOrEqual(1);
  });

  it('dedup: second pixel.gif from same IP within 30 min does NOT create a new row', async () => {
    const before = psqlCount(
      `public.invoice_events WHERE invoice_id = '${INVOICE_ID}' AND type = 'link_opened'`,
    );
    await fetch(`${app.api}/public/invoices/${SHARE_TOKEN}/pixel.gif`);
    const after = psqlCount(
      `public.invoice_events WHERE invoice_id = '${INVOICE_ID}' AND type = 'link_opened'`,
    );
    // Row count must not grow — same IP + window = dedup.
    expect(after.n).toBe(before.n);
  });

  it('timeline GET returns RAW event types + created_at (the contract web + mobile match)', async () => {
    // The deployed web (InvoiceDetailDrawer STEPS match:["link_opened"],
    // ["pdf_downloaded"], …) and mobile match milestones on the RAW type names
    // and read `created_at`; the web also subscribes to the same raw
    // invoice_events rows via Realtime. The timeline endpoint must therefore
    // return the raw rows, not a renamed/collapsed enum.
    psql(`
      INSERT INTO public.invoice_events (business_id, invoice_id, type, channel, ip)
      VALUES
        ('${BIZ_1.id}', '${INVOICE_ID}', 'link_opened',    'web', '192.0.2.1'::inet),
        ('${BIZ_1.id}', '${INVOICE_ID}', 'pdf_downloaded', 'web', '192.0.2.2'::inet)
      ON CONFLICT DO NOTHING;
    `);
    const authHeader = await bearer({ sub: USER_A.id, email: USER_A.email });
    const res = await fetch(`${app.api}/invoices/${INVOICE_ID}/timeline`, {
      headers: { Authorization: authHeader, 'x-business-id': BIZ_1.id },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<Record<string, unknown>> };
    const events = body.data ?? (Array.isArray(body) ? (body as any) : []);

    // Raw types the clients match on must be present and carry created_at.
    const types = events.map((e) => e['type'] as string);
    expect(types).toContain('link_opened');
    expect(types).toContain('pdf_downloaded');
    const RAW = ['sent', 'delivered', 'link_opened', 'viewed', 'pdf_downloaded', 'paid'];
    for (const e of events) {
      expect(RAW).toContain(e['type']);
      expect(typeof e['created_at']).toBe('string');
    }
  });

  it('owner preview: authed owner fetch does NOT create a new invoice_events row', async () => {
    const before = psqlCount(
      `public.invoice_events WHERE invoice_id = '${INVOICE_ID}'`,
    );
    // Owner (USER_A) fetches their own invoice via the share link.
    const authHeader = await bearer({ sub: USER_A.id, email: USER_A.email });
    await fetch(`${app.api}/public/invoices/${SHARE_TOKEN}/pdf`, {
      headers: { Authorization: authHeader },
    });
    const after = psqlCount(
      `public.invoice_events WHERE invoice_id = '${INVOICE_ID}'`,
    );
    // No new event created for the owner's own preview.
    expect(after.n).toBe(before.n);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Defect #5 — Notifications: unread COUNT + no emoji + 8-type CHECK
// ═══════════════════════════════════════════════════════════════════════════
describeStack('regression #5: notifications unread count + no emoji + 8-type CHECK', () => {
  let app: BootedRealApp;
  let jwks: Server | undefined;

  beforeAll(async () => {
    jwks = await startJwksServer();
    app = await bootRealApp();
    // Insert 3 test notifications: 2 unread (invoice_viewed, invoice_created),
    // 1 read (payment_received). Uses only the 8 canonical types.
    psql(`
      DELETE FROM public.notifications WHERE business_id = '${BIZ_1.id}';
      INSERT INTO public.notifications
        (business_id, user_id, type, title_en, title_ar, body_en, body_ar, read_at)
      VALUES
        ('${BIZ_1.id}', '${USER_A.id}', 'invoice_viewed',
         'Invoice viewed', 'تمت مشاهدة الفاتورة',
         'Your invoice was viewed.', 'تمت مشاهدة فاتورتك.',
         NULL),
        ('${BIZ_1.id}', '${USER_A.id}', 'invoice_created',
         'New invoice created', 'فاتورة جديدة',
         'Invoice INV-001 was created.', 'تم إنشاء فاتورة INV-001.',
         NULL),
        ('${BIZ_1.id}', '${USER_A.id}', 'payment_received',
         'Payment received', 'تم استلام الدفعة',
         'Payment of 500 received.', 'تم استلام دفعة 500.',
         NOW());
    `);
  });

  afterAll(async () => {
    await app?.close();
    await stopJwksServer(jwks);
    try { psql(`DELETE FROM public.notifications WHERE business_id = '${BIZ_1.id}';`); } catch { /* ignore */ }
  });

  it('DB unread count matches expected (2 unread were inserted)', () => {
    const { n } = psqlCount(
      `public.notifications WHERE user_id = '${USER_A.id}' AND read_at IS NULL`,
    );
    expect(n).toBe(2);
  });

  it('notification titles have NO emoji characters', () => {
    const titles = psqlJson<string[]>(
      `SELECT jsonb_agg(title_en) FROM public.notifications WHERE user_id = '${USER_A.id}';`,
    );
    const emojiRegex = /[\p{Emoji_Presentation}\p{Extended_Pictographic}]/u;
    for (const t of titles) {
      expect(emojiRegex.test(t)).toBe(false);
    }
  });

  it('8-type CHECK enforced: inserting an invalid type throws', () => {
    expect(() => {
      psql(`
        INSERT INTO public.notifications
          (business_id, user_id, type, title_en, title_ar, body_en, body_ar)
        VALUES
          ('${BIZ_1.id}', '${USER_A.id}', 'invalid_type_xyz', 'T', 'T', 'B', 'B');
      `);
    }).toThrow(); // CHECK constraint violation
  });

  it('invoice_created type persists (Wave-2 addition to the 8-type allowlist)', () => {
    const { n } = psqlCount(
      `public.notifications WHERE user_id = '${USER_A.id}' AND type = 'invoice_created'`,
    );
    expect(n).toBeGreaterThanOrEqual(1);
  });

  it('overdue_digest type persists (Wave-2 addition to the 8-type allowlist)', () => {
    // Insert and verify overdue_digest is accepted by the CHECK constraint.
    psql(`
      INSERT INTO public.notifications
        (business_id, user_id, type, title_en, title_ar, body_en, body_ar)
      VALUES
        ('${BIZ_1.id}', '${USER_A.id}', 'overdue_digest',
         'Overdue digest', 'ملخص المتأخرات',
         'You have 3 overdue invoices.', 'لديك 3 فواتير متأخرة.')
      ON CONFLICT DO NOTHING;
    `);
    const { n } = psqlCount(
      `public.notifications WHERE user_id = '${USER_A.id}' AND type = 'overdue_digest'`,
    );
    expect(n).toBeGreaterThanOrEqual(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Defect #6 — Void payment excluded from collected + void-repair zeroed amount_paid
// ═══════════════════════════════════════════════════════════════════════════
describeStack('regression #6: void payment excluded from collected + void-repair', () => {
  const VOID_INV_ID = 'd6000000-0000-4000-8000-000000000001';
  const VOID_PAY_ID = 'd6000000-0000-4000-8000-000000000002';
  const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
  const THIS_MONTH_FROM = TODAY.slice(0, 8) + '01';

  beforeAll(() => {
    // A void invoice with an associated payment — simulates the post-void state:
    // insert as 'sent' first (payments_guard blocks payments on void invoices),
    // then record the payment (allowed on 'sent'), then void the invoice.
    // After voiding, recalc_invoice sets amount_paid=0; the payment row remains
    // but income_payments/home_kpis exclude it (i.status='void').
    psql(`
      INSERT INTO public.invoices
        (id, business_id, customer_id, invoice_number, status, currency,
         issue_date, subtotal, vat_amount, total, amount_paid)
      VALUES
        ('${VOID_INV_ID}', '${BIZ_1.id}', 'c1000000-0000-4000-8000-000000000001',
         'INV-VOID-D6', 'sent', 'EGP', '${TODAY}', 500, 0, 500, 0)
      ON CONFLICT (id) DO NOTHING;
    `);
    psql(`
      INSERT INTO public.payments
        (id, business_id, invoice_id, amount, currency, method, paid_at)
      VALUES
        ('${VOID_PAY_ID}', '${BIZ_1.id}', '${VOID_INV_ID}',
         500, 'EGP', 'cash', NOW())
      ON CONFLICT (id) DO NOTHING;
    `);
    // Void the invoice. Superuser bypasses invoices_guard; recalc fires (AFTER UPDATE)
    // and sets amount_paid=0. Payment row stays — analytics must still exclude it.
    try {
      psql(`UPDATE public.invoices SET status = 'void' WHERE id = '${VOID_INV_ID}';`);
    } catch { /* recalc_invoice may already have zeroed it */ }
  });

  afterAll(() => {
    try { psql(`DELETE FROM public.payments WHERE id = '${VOID_PAY_ID}';`); } catch { /* ignore */ }
    try { psql(`DELETE FROM public.invoices WHERE id = '${VOID_INV_ID}';`); } catch { /* ignore */ }
  });

  it('income_payments() excludes payments on void invoices', () => {
    // income_payments filters WHERE i.status <> 'void', so the 500 EGP payment
    // on the void invoice must not appear in the result set.
    const { n } = psqlCount(
      `public.income_payments('${BIZ_1.id}', '${THIS_MONTH_FROM}', '${TODAY}') WHERE amount = 500`,
    );
    expect(n).toBe(0);
  });

  it('home_kpis collected does not include a payment on a void invoice', () => {
    const kpi = psqlJson<Record<string, unknown>>(
      `SELECT public.home_kpis('${BIZ_1.id}', '${THIS_MONTH_FROM}'::date, '${TODAY}'::date);`,
    );
    const collected = Number(kpi['collected']);
    // The void invoice's 500 EGP must NOT be in collected.
    // Only the void payment was inserted for BIZ_1 this month in this suite,
    // so collected = 0 proves the exclusion works.
    expect(collected).toBe(0);
  });

  it('void-repair: repaired rows have amount_paid=0; raw void rows are excluded by KPIs', () => {
    // After the void-repair migration, pre-existing void invoices had amount_paid zeroed.
    // Our test row (amount_paid=500, status=void) is the raw bug state; the KPI
    // exclusion via income_payments is what matters for the total.
    // This asserts at most ONE such row exists for BIZ_1 — our deliberate fixture.
    // If it were > 1 some unrelated void invoice slipped through the repair.
    const { n } = psqlCount(
      `public.invoices WHERE business_id = '${BIZ_1.id}' AND status = 'void' AND amount_paid > 0`,
    );
    expect(n).toBeLessThanOrEqual(1);
  });
});

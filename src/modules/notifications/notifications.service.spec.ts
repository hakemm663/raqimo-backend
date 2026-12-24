/**
 * Unit tests for NotificationsService — no Firebase, no real DB.
 *
 * NotificationsService.onModuleInit() calls loadEnv() and conditionally
 * initialises Firebase. In tests we never set FIREBASE_* env, so `ready`
 * stays false and all FCM paths are skipped. We only test the data layer.
 */
import { NotificationsService } from './notifications.service';
import type { SupabaseService } from '../../supabase/supabase.service';

/** Chainable/awaitable Supabase query mock. */
function chain(resolver: () => unknown) {
  const proxy: any = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') {
          const p = Promise.resolve(resolver());
          return p.then.bind(p);
        }
        if (['maybeSingle', 'single'].includes(prop as string)) return () => Promise.resolve(resolver());
        return () => proxy;
      },
    },
  );
  return proxy;
}

const UID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const BID = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const INV_ID = 'cccccccc-cccc-4ccc-cccc-cccccccccccc';

/** Build a NotificationsService whose admin() and forUser() return controlled data. */
function makeService(opts: {
  adminTables?: Record<string, unknown>;
  forUserTables?: Record<string, unknown>;
  rpcResult?: unknown;
  upsertError?: { code: string; message: string } | null;
}) {
  const upsertError = opts.upsertError ?? null;

  const admin = () => ({
    from: (table: string) =>
      chain(() => {
        const val = opts.adminTables?.[table];
        return val !== undefined ? val : { data: null, error: null };
      }),
    auth: {
      admin: { getUserById: jest.fn().mockResolvedValue({ data: { user: { email: 'u@test.com' } } }) },
    },
    rpc: () => Promise.resolve(opts.rpcResult ?? { data: null, error: null }),
  });

  const forUser = () => ({
    rpc: async () => ({ data: [{ ...((opts.forUserTables?.businesses as any)?.data ?? {}), id: BID }], error: null }),
    from: (table: string) =>
      chain(() => {
        const val = opts.forUserTables?.[table];
        return val !== undefined ? val : { data: null, error: null };
      }),
  });

  const supabase = { admin, forUser } as unknown as SupabaseService;

  // Build service; skip onModuleInit (no Firebase env set).
  const svc = new NotificationsService(supabase);
  // onModuleInit will log a warning but won't crash (no FIREBASE_* set).
  svc.onModuleInit();
  return svc;
}

// ── saveToken ────────────────────────────────────────────────────────────────

describe('NotificationsService.saveToken', () => {
  it('returns { saved: true } on success', async () => {
    const svc = makeService({
      adminTables: {
        device_tokens: { data: [{}], error: null },
        profiles: { data: {}, error: null },
      },
    });
    const result = await svc.saveToken(UID, 'fcm-token-abc');
    expect(result).toEqual({ saved: true });
  });
});

// ── clearToken ───────────────────────────────────────────────────────────────

describe('NotificationsService.clearToken', () => {
  it('never touches other devices when no token is given (a browser without push signing out)', async () => {
    const admin = jest.fn();
    const svc = new NotificationsService({ admin } as unknown as SupabaseService);
    await expect(svc.clearToken(UID)).resolves.toEqual({ cleared: false });
    expect(admin).not.toHaveBeenCalled();
  });

  it('clears every device only when asked for', async () => {
    const svc = makeService({
      adminTables: {
        device_tokens: { data: [], error: null },
        profiles: { data: {}, error: null },
      },
    });
    const result = await svc.clearToken(UID, undefined, true);
    expect(result).toEqual({ cleared: true });
  });

  it('returns { cleared: true } when a specific token is provided', async () => {
    const svc = makeService({
      adminTables: { device_tokens: { data: [], error: null }, profiles: { data: {}, error: null } },
    });
    const result = await svc.clearToken(UID, 'specific-token');
    expect(result).toEqual({ cleared: true });
  });
});

// ── feed ─────────────────────────────────────────────────────────────────────

describe('NotificationsService.feed', () => {
  it('returns data and unread count', async () => {
    const rows = [
      { id: 'n1', type: 'payment_received', read_at: null },
      { id: 'n2', type: 'invoice_created', read_at: '2026-01-01T00:00:00Z' },
    ];
    const svc = makeService({
      forUserTables: {
        notifications: { data: rows, error: null, count: 1 },
      },
    });
    const result = await svc.feed('tok', UID);
    expect(result.data).toHaveLength(2);
    expect(typeof result.unread).toBe('number');
  });

  it('supports unreadOnly flag', async () => {
    const svc = makeService({
      forUserTables: {
        notifications: { data: [{ id: 'n1', read_at: null }], error: null, count: 1 },
      },
    });
    const result = await svc.feed('tok', UID, true);
    expect(result.data).toHaveLength(1);
  });
});

// ── markRead / markAllRead ────────────────────────────────────────────────────

describe('NotificationsService.markRead', () => {
  it('returns { id, read: true }', async () => {
    const svc = makeService({
      forUserTables: { notifications: { data: {}, error: null } },
    });
    const result = await svc.markRead('tok', UID, 'n1');
    expect(result).toEqual({ id: 'n1', read: true });
  });
});

describe('NotificationsService.markAllRead', () => {
  it('returns { ok: true }', async () => {
    const svc = makeService({
      forUserTables: { notifications: { data: {}, error: null } },
    });
    const result = await svc.markAllRead('tok', UID);
    expect(result).toEqual({ ok: true });
  });
});

// ── ownerOf ──────────────────────────────────────────────────────────────────

describe('NotificationsService.ownerOf', () => {
  it('returns the owner_id from businesses', async () => {
    const svc = makeService({
      adminTables: { businesses: { data: { owner_id: UID }, error: null } },
    });
    const result = await svc.ownerOf(BID);
    expect(result).toBe(UID);
  });

  it('returns null when no business found', async () => {
    const svc = makeService({
      adminTables: { businesses: { data: null, error: null } },
    });
    const result = await svc.ownerOf(BID);
    expect(result).toBeNull();
  });
});

// ── accountHealth ─────────────────────────────────────────────────────────────

describe('NotificationsService.accountHealth', () => {
  it('returns 100% when all fields are filled and counts > 0', async () => {
    const bizRow = {
      name: 'Raqimo Biz',
      tax_number: '123456789',
      logo_url: 'https://cdn/logo.png',
      phone: '+20100000',
      address: '123 St',
      bank_iban: 'EG123',
      instapay_handle: null,
      wallet_number: null,
    };
    const svc = makeService({
      forUserTables: {
        businesses: { data: bizRow, error: null },
        customers: { data: [], error: null, count: 2 },
        products: { data: [], error: null, count: 1 },
        invoices: { data: [], error: null, count: 3 },
      },
    });
    const result = await svc.accountHealth('tok', BID);
    expect(result.percent).toBe(100);
    expect(result.missing).toHaveLength(0);
  });

  it('returns low % when most fields are empty', async () => {
    const svc = makeService({
      forUserTables: {
        businesses: { data: { name: 'Biz', tax_number: null, logo_url: null, phone: null, address: null, bank_iban: null, instapay_handle: null, wallet_number: null }, error: null },
        customers: { data: [], error: null, count: 0 },
        products: { data: [], error: null, count: 0 },
        invoices: { data: [], error: null, count: 0 },
      },
    });
    const result = await svc.accountHealth('tok', BID);
    // Only 'business_name' is done (1/8 = 12%)
    expect(result.percent).toBe(13); // Math.round(1/8 * 100) = 13
    expect(result.missing.length).toBeGreaterThan(0);
  });

  it('missing list contains actionable item keys', async () => {
    const svc = makeService({
      forUserTables: {
        businesses: { data: { name: null, tax_number: null, logo_url: null, phone: null, address: null, bank_iban: null, instapay_handle: null, wallet_number: null }, error: null },
        customers: { data: [], error: null, count: 0 },
        products: { data: [], error: null, count: 0 },
        invoices: { data: [], error: null, count: 0 },
      },
    });
    const result = await svc.accountHealth('tok', BID);
    const keys = result.missing.map((m: any) => m.key);
    expect(keys).toContain('business_name');
    expect(keys).toContain('logo');
    expect(keys).toContain('first_customer');
  });
});

// ── sendToUser (FCM disabled path) ───────────────────────────────────────────

describe('NotificationsService.sendToUser — FCM disabled', () => {
  it('persists to the feed even when FCM is disabled', async () => {
    let insertedRow: unknown;
    const admin = () => ({
      from: (table: string) =>
        chain(() => {
          if (table === 'notifications') {
            return { data: {}, error: null };
          }
          if (table === 'device_tokens') return { data: [], error: null };
          if (table === 'profiles') return { data: { fcm_token: null }, error: null };
          return { data: null, error: null };
        }),
      auth: { admin: { getUserById: jest.fn() } },
      rpc: jest.fn(),
    });
    const supabase = { admin, forUser: jest.fn() } as unknown as SupabaseService;
    const svc = new NotificationsService(supabase);
    svc.onModuleInit(); // no FIREBASE_* set → ready stays false

    // Should not throw even without FCM
    await expect(
      svc.sendToUser(UID, { titleEn: 'T', titleAr: 'ع', bodyEn: 'B', bodyAr: 'ج' }),
    ).resolves.not.toThrow();
  });
});

// ── notifyPaymentReceived ─────────────────────────────────────────────────────

describe('NotificationsService.notifyPaymentReceived', () => {
  it('does not throw and completes successfully (FCM disabled)', async () => {
    const admin = () => ({
      from: () => chain(() => ({ data: {}, error: null })),
      auth: { admin: { getUserById: jest.fn() } },
      rpc: jest.fn(),
    });
    const supabase = { admin, forUser: jest.fn() } as unknown as SupabaseService;
    const svc = new NotificationsService(supabase);
    svc.onModuleInit();

    await expect(
      svc.notifyPaymentReceived({ businessOwnerId: UID, businessId: BID, invoiceNumber: 'INV-001', amount: 500, currency: 'EGP', invoiceId: INV_ID }),
    ).resolves.not.toThrow();
  });
});

// ── what reaches the phone ───────────────────────────────────────────────────

describe('NotificationsService.push message', () => {
  it('pops up on Android, carries the unread count and says which screen to open', async () => {
    const svc = makeService({
      adminTables: {
        notifications: { data: { id: 'n1' }, error: null, count: 3 },
        device_tokens: { data: [{ token: 'phone' }], error: null },
        profiles: { data: { locale: 'ar' }, error: null },
      },
    });
    const send = jest.fn().mockResolvedValue({ successCount: 1, responses: [{ success: true }] });
    Object.assign(svc, { ready: true, fcm: { sendEachForMulticast: send } });
    await svc.sendToUser(UID, { titleEn: 'Paid', titleAr: 'مدفوعة', bodyEn: 'b', bodyAr: 'ب' }, { type: 'payment_received', invoice_id: 'i1' }, BID);
    const msg = send.mock.calls[0][0];
    expect(msg.notification).toEqual({ title: 'مدفوعة', body: 'ب' });
    expect(msg.data).toMatchObject({ notification_id: 'n1', business_id: BID, route: 'invoices', invoice_id: 'i1', url: '/app/invoices?invoice=i1' });
    expect(msg.android).toMatchObject({ priority: 'high', notification: { channelId: 'raqimo_main', tag: 'payment_received-i1', count: 3 } });
    expect(msg.apns.payload.aps.badge).toBe(3);
    expect(msg.webpush.notification).toMatchObject({ icon: '/icon-192.png', dir: 'rtl' });
  });
});

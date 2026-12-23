import { ForbiddenException, BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { BusinessesService } from './businesses.service';
import { LogoUploadUrlDto } from './businesses.dto';
import type { SupabaseService } from '../../supabase/supabase.service';
import type { NotificationsService } from '../notifications/notifications.service';

/**
 * A tiny chainable/awaitable Supabase query mock: every builder method returns
 * the same proxy; awaiting it (or calling maybeSingle/single) resolves to the
 * value the `resolver` produces for that table.
 */
function chain(resolver: () => any) {
  const proxy: any = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'then') {
          const p = Promise.resolve(resolver());
          return p.then.bind(p);
        }
        if (prop === 'maybeSingle' || prop === 'single') {
          return () => Promise.resolve(resolver());
        }
        return () => proxy;
      },
    },
  );
  return proxy;
}

function makeService(opts: {
  role?: string | null;
  createSignedUploadUrl?: jest.Mock;
  remove?: jest.Mock;
  bizSelect?: any;
  bizUpdate?: any;
}) {
  const createSignedUploadUrl =
    opts.createSignedUploadUrl ??
    jest.fn().mockResolvedValue({ data: { signedUrl: 'https://signed.example/put' }, error: null });
  const remove = opts.remove ?? jest.fn().mockResolvedValue({ data: [{}], error: null });

  const forUser = () => ({
    from: (table: string) =>
      chain(() => {
        if (table === 'business_members') {
          return { data: opts.role === null ? null : { role: opts.role ?? 'owner' }, error: null };
        }
        if (table === 'businesses') {
          // deleteLogo selects logo_path; logoComplete updates + selects.
          return opts.bizUpdate ?? opts.bizSelect ?? { data: { id: 'b1', logo_url: null, logo_path: null }, error: null };
        }
        return { data: null, error: null };
      }),
    storage: { from: () => ({ createSignedUploadUrl, remove }) },
  });

  const supabase = { forUser } as unknown as SupabaseService;
  const notifications = {} as unknown as NotificationsService;
  const svc = new BusinessesService(supabase, notifications, { sendWelcomes: jest.fn() } as any);
  return { svc, createSignedUploadUrl, remove };
}

const BID = '11111111-1111-1111-1111-111111111111';
const UID = '22222222-2222-2222-2222-222222222222';

describe('BusinessesService — logo', () => {
  it('mints a signed upload URL for an owner and namespaces the path by business', async () => {
    const { svc, createSignedUploadUrl } = makeService({ role: 'owner' });
    const res = await svc.logoUploadUrl('tok', UID, BID, {
      fileName: 'logo.png',
      contentType: 'image/png',
      fileSizeBytes: 1000,
    });
    expect(res.signedUrl).toBe('https://signed.example/put');
    expect(res.storagePath.startsWith(`${BID}/`)).toBe(true);
    expect(res.storagePath.endsWith('.png')).toBe(true);
    expect(createSignedUploadUrl).toHaveBeenCalledWith(res.storagePath);
  });

  it('rejects a non-admin (viewer) with 403', async () => {
    const { svc } = makeService({ role: 'viewer' });
    await expect(
      svc.logoUploadUrl('tok', UID, BID, { fileName: 'l.png', contentType: 'image/png', fileSizeBytes: 1000 }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rejects a caller who is not a member at all with 403', async () => {
    const { svc } = makeService({ role: null });
    await expect(
      svc.logoUploadUrl('tok', UID, BID, { fileName: 'l.png', contentType: 'image/png', fileSizeBytes: 1000 }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('persists a public logo_url on complete', async () => {
    const { svc } = makeService({
      role: 'admin',
      bizUpdate: { data: { id: BID, logo_url: 'x', logo_path: 'y' }, error: null },
    });
    const res = await svc.logoComplete('tok', UID, BID, { storagePath: `${BID}/logo-1.png` });
    expect(res.logoUrl).toBe(
      `https://test.supabase.co/storage/v1/object/public/business-logos/${BID}/logo-1.png`,
    );
  });

  it('rejects a complete whose storagePath belongs to another business (400)', async () => {
    const { svc } = makeService({ role: 'owner' });
    await expect(
      svc.logoComplete('tok', UID, BID, { storagePath: `99999999-9999-9999-9999-999999999999/logo.png` }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('removes the object and clears the columns on delete', async () => {
    const { svc, remove } = makeService({
      role: 'owner',
      bizSelect: { data: { logo_path: `${BID}/logo-1.png` }, error: null },
    });
    const res = await svc.deleteLogo('tok', UID, BID);
    expect(remove).toHaveBeenCalledWith([`${BID}/logo-1.png`]);
    expect(res).toEqual({ ok: true });
  });
});

function logoErrors(payload: Record<string, unknown>): string[] {
  const dto = plainToInstance(LogoUploadUrlDto, payload);
  return validateSync(dto).flatMap((e) => Object.keys(e.constraints ?? {}));
}

describe('LogoUploadUrlDto validation', () => {
  it('accepts a valid png under 5 MB', () => {
    expect(logoErrors({ fileName: 'a.png', contentType: 'image/png', fileSizeBytes: 1024 })).toHaveLength(0);
  });
  it('rejects an unsupported content type', () => {
    expect(logoErrors({ fileName: 'a.gif', contentType: 'image/gif', fileSizeBytes: 1024 })).toContain('isIn');
  });
  it('rejects a file over 5 MB', () => {
    expect(logoErrors({ fileName: 'a.png', contentType: 'image/png', fileSizeBytes: 6 * 1024 * 1024 })).toContain('max');
  });
});

describe('BusinessesService — create', () => {
  it('sends the welcome / trial-started email right away for the new business', async () => {
    const single = jest.fn().mockResolvedValue({ data: { id: BID }, error: null });
    const forUser = () => ({ rpc: async () => ({ data: [{ id: BID }], error: null }), from: () => ({ select: () => ({ eq: async () => ({ data: [], error: null }) }), insert: () => ({ select: () => ({ single }) }) }) });
    const notifications = { accountHealth: jest.fn().mockResolvedValue({ percent: 0, missing: [] }), notifyAccountCreated: jest.fn() };
    const lifecycle = { sendWelcomes: jest.fn().mockResolvedValue(1) };
    const svc = new BusinessesService({ forUser } as any, notifications as any, lifecycle as any);
    await svc.create('tok', UID, { name: 'Elunzz' } as any);
    expect(lifecycle.sendWelcomes).toHaveBeenCalledWith({ businessId: BID });
  });

  it('never fails sign-up when the email fails', async () => {
    const single = jest.fn().mockResolvedValue({ data: { id: BID }, error: null });
    const forUser = () => ({ rpc: async () => ({ data: [{ id: BID }], error: null }), from: () => ({ select: () => ({ eq: async () => ({ data: [], error: null }) }), insert: () => ({ select: () => ({ single }) }) }) });
    const lifecycle = { sendWelcomes: jest.fn().mockRejectedValue(new Error('mail down')) };
    const svc = new BusinessesService({ forUser } as any, { accountHealth: jest.fn().mockRejectedValue(new Error('x')) } as any, lifecycle as any);
    await expect(svc.create('tok', UID, { name: 'Elunzz' } as any)).resolves.toMatchObject({ id: BID });
  });
});

describe('C5: POST /businesses never auto-creates a business for an invited employee', () => {
  const build = (members: any[]) => {
    const inserts: any[] = [];
    const forUser = () => ({
      rpc: async () => ({ data: [{ id: 'new-biz' }], error: null }),
      from: (table: string) => {
        const q: any = new Proxy({}, {
          get(_t, prop) {
            if (prop === 'then') { const p = Promise.resolve(table === 'business_members' ? { data: members, error: null } : { data: null, error: null }); return p.then.bind(p); }
            if (prop === 'single' || prop === 'maybeSingle') return () => Promise.resolve({ data: { id: 'new-biz' }, error: null });
            if (prop === 'insert') return (row: any) => { inserts.push({ table, row }); return q; };
            return () => q;
          },
        });
        return q;
      },
    });
    const notifications = { accountHealth: jest.fn().mockResolvedValue({ percent: 0, missing: [] }), notifyAccountCreated: jest.fn() };
    const lifecycle = { sendWelcomes: jest.fn().mockResolvedValue(0) };
    return { svc: new BusinessesService({ forUser } as any, notifications as any, lifecycle as any), inserts };
  };

  it('a member of a team who owns nothing → 409 invited_member, nothing inserted', async () => {
    const { svc, inserts } = build([{ business_id: 'd13b209c-team', role: 'sales' }]);
    await expect(svc.create('t', 'u1', { name: 'My Business' } as any)).rejects.toMatchObject({ status: 409, response: expect.objectContaining({ error: 'invited_member', businessId: 'd13b209c-team' }) });
    expect(inserts).toEqual([]);
  });

  it('a brand-new owner (no memberships) or someone who already owns a business can still create one', async () => {
    for (const members of [[], [{ business_id: 'b0', role: 'owner' }, { business_id: 'b1', role: 'staff' }]]) {
      const { svc, inserts } = build(members);
      await expect(svc.create('t', 'u1', { name: 'Nile Foods' } as any)).resolves.toMatchObject({ id: 'new-biz' });
      expect(inserts.map((i) => i.table)).toEqual(['businesses']);
    }
  });
});

import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { TeamService } from './team.service';
import type { SupabaseService } from '../../supabase/supabase.service';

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

const BID = '11111111-1111-1111-1111-111111111111';
const ACTOR_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const TARGET_ID = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';

function makeService(opts: {
  members?: unknown[] | null;
  targetMember?: { role: string } | null;
  rpcTargetId?: string | null;
  rpcError?: { code: string; message: string } | null;
  existingMember?: { role: string } | null;
  insertResult?: unknown;
  updateResult?: unknown;
}) {
  const admin = () => ({
    from: (table: string) =>
      chain(() => {
        if (table === 'business_members') {
          // Differentiate: update result vs insert result
          return opts.insertResult ?? opts.updateResult ?? { data: { user_id: TARGET_ID, role: 'viewer', created_at: new Date().toISOString() }, error: null };
        }
        if (table === 'profiles') return { data: (opts.members ?? []).map((m: any) => ({ id: m.user_id ?? TARGET_ID, full_name: 'Test User' })), error: null };
        return { data: null, error: null };
      }),
    auth: {
      admin: {
        getUserById: jest.fn().mockResolvedValue({ data: { user: { email: 'target@test.com' } } }),
      },
    },
    rpc: () => Promise.resolve(
      opts.rpcError
        ? { data: null, error: opts.rpcError }
        : { data: opts.rpcTargetId, error: null },
    ),
  });

  const forUser = () => ({
    // Plan for the team-login limit (assertSeatAvailable): unlimited unless a test says otherwise.
    rpc: () => Promise.resolve({ data: 'business', error: null }),
    from: (table: string) =>
      chain(() => {
        if (table === 'business_members') {
          if (opts.members !== undefined) {
            return { data: opts.members, error: null };
          }
          if (opts.targetMember !== undefined) {
            return { data: opts.targetMember, error: null };
          }
          if (opts.existingMember !== undefined) {
            return { data: opts.existingMember, error: null };
          }
          return { data: { role: 'admin' }, error: null };
        }
        return { data: null, error: null };
      }),
  });

  const supabase = { admin, forUser } as unknown as SupabaseService;
  const audit = { record: jest.fn() } as any;
  return new TeamService(supabase, audit, { get: () => undefined } as any, { send: jest.fn() } as any);
}

// ── list ──────────────────────────────────────────────────────────────────────

describe('TeamService.list', () => {
  it('returns an empty array when there are no members', async () => {
    const svc = makeService({ members: [] });
    const result = await svc.list('tok', BID);
    expect(result).toEqual([]);
  });

  it('merges profile names and auth emails into member list', async () => {
    const members = [{ user_id: TARGET_ID, role: 'admin', created_at: '2026-01-01' }];
    const adminFn = () => ({
      from: (table: string) =>
        chain(() => {
          if (table === 'profiles') return { data: [{ id: TARGET_ID, full_name: 'Target User' }], error: null };
          if (table === 'business_members') return { data: members, error: null };
          return { data: null, error: null };
        }),
      auth: {
        admin: { getUserById: jest.fn().mockResolvedValue({ data: { user: { email: 'target@test.com' } } }) },
      },
      rpc: jest.fn(),
    });
    const forUserFn = () => ({
      from: () => chain(() => ({ data: members, error: null })),
    });
    const supabase = { admin: adminFn, forUser: forUserFn } as unknown as SupabaseService;
    const svc = new TeamService(supabase, { record: jest.fn() } as any, { get: () => undefined } as any, { send: jest.fn() } as any);
    const result = await svc.list('tok', BID);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ userId: TARGET_ID, role: 'admin', fullName: 'Target User', email: 'target@test.com' });
  });
});

// ── invite ────────────────────────────────────────────────────────────────────

describe('TeamService.invite', () => {
  it('returns pending=true when the email has no Raqimo account', async () => {
    const svc = makeService({ rpcTargetId: null });
    const result = await svc.invite('tok', BID, ACTOR_ID, { email: 'new@test.com', role: 'viewer' });
    expect(result).toMatchObject({ invited: false, pending: true });
  });

  it('throws BadRequestException when inviting yourself', async () => {
    const svc = makeService({ rpcTargetId: ACTOR_ID });
    await expect(svc.invite('tok', BID, ACTOR_ID, { email: 'me@test.com', role: 'viewer' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('throws ConflictException when target is already a member', async () => {
    const adminFn = () => ({
      from: () => chain(() => ({ data: { user_id: TARGET_ID, role: 'viewer', created_at: '2026-01-01' }, error: null })),
      auth: { admin: { getUserById: jest.fn() } },
      rpc: () => Promise.resolve({ data: TARGET_ID, error: null }),
    });
    const forUserFn = () => ({
      from: () => chain(() => ({ data: { role: 'viewer' }, error: null })),
    });
    const supabase = { admin: adminFn, forUser: forUserFn } as unknown as SupabaseService;
    const svc = new TeamService(supabase, { record: jest.fn() } as any, { get: () => undefined } as any, { send: jest.fn() } as any);
    await expect(svc.invite('tok', BID, ACTOR_ID, { email: 'existing@test.com', role: 'viewer' }))
      .rejects.toBeInstanceOf(ConflictException);
  });

  it('returns invited=true and records an audit event on success', async () => {
    const audit = { record: jest.fn() };
    const adminFn = () => ({
      from: () =>
        chain(() => ({ data: { user_id: TARGET_ID, role: 'viewer', created_at: '2026-01-01' }, error: null })),
      auth: { admin: { getUserById: jest.fn() } },
      rpc: () => Promise.resolve({ data: TARGET_ID, error: null }),
    });
    const forUserFn = () => ({
      rpc: () => Promise.resolve({ data: 'business', error: null }),
      from: () => chain(() => ({ data: null, error: null })),
    });
    const supabase = { admin: adminFn, forUser: forUserFn } as unknown as SupabaseService;
    const svc = new TeamService(supabase, audit as any, { get: () => undefined } as any, { send: jest.fn() } as any);
    const result = await svc.invite('tok', BID, ACTOR_ID, { email: 'new@test.com', role: 'viewer' });
    expect(result).toMatchObject({ invited: true, userId: TARGET_ID });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'team.invite' }));
  });
});

// ── changeRole ────────────────────────────────────────────────────────────────

describe('TeamService.changeRole', () => {
  it('throws ForbiddenException when target is the owner', async () => {
    const forUserFn = () => ({
      from: () => chain(() => ({ data: { role: 'owner' }, error: null })),
    });
    const supabase = { admin: jest.fn(), forUser: forUserFn } as unknown as SupabaseService;
    const svc = new TeamService(supabase, { record: jest.fn() } as any, { get: () => undefined } as any, { send: jest.fn() } as any);
    await expect(svc.changeRole('tok', BID, ACTOR_ID, TARGET_ID, { role: 'admin' }))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it('throws ForbiddenException when actor tries to change their own role', async () => {
    const forUserFn = () => ({
      from: () => chain(() => ({ data: { role: 'admin' }, error: null })),
    });
    const supabase = { admin: jest.fn(), forUser: forUserFn } as unknown as SupabaseService;
    const svc = new TeamService(supabase, { record: jest.fn() } as any, { get: () => undefined } as any, { send: jest.fn() } as any);
    // TARGET_ID === ACTOR_ID
    await expect(svc.changeRole('tok', BID, ACTOR_ID, ACTOR_ID, { role: 'viewer' }))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it('updates the role and records an audit event', async () => {
    const audit = { record: jest.fn() };
    const forUserFn = () => ({
      from: () => chain(() => ({ data: { role: 'viewer' }, error: null })),
    });
    const adminFn = () => ({
      from: () =>
        chain(() => ({ data: { user_id: TARGET_ID, role: 'admin' }, error: null })),
      auth: { admin: { getUserById: jest.fn() } },
      rpc: jest.fn(),
    });
    const supabase = { admin: adminFn, forUser: forUserFn } as unknown as SupabaseService;
    const svc = new TeamService(supabase, audit as any, { get: () => undefined } as any, { send: jest.fn() } as any);
    const result = await svc.changeRole('tok', BID, ACTOR_ID, TARGET_ID, { role: 'admin' });
    expect(result).toMatchObject({ user_id: TARGET_ID, role: 'admin' });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'team.role' }));
  });
});

// ── removeMember ──────────────────────────────────────────────────────────────

describe('TeamService.removeMember', () => {
  it('throws ForbiddenException when removing the owner', async () => {
    const forUserFn = () => ({
      from: () => chain(() => ({ data: { role: 'owner' }, error: null })),
    });
    const supabase = { admin: jest.fn(), forUser: forUserFn } as unknown as SupabaseService;
    const svc = new TeamService(supabase, { record: jest.fn() } as any, { get: () => undefined } as any, { send: jest.fn() } as any);
    await expect(svc.removeMember('tok', BID, ACTOR_ID, TARGET_ID))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it('throws ForbiddenException when actor removes themselves', async () => {
    const forUserFn = () => ({
      from: () => chain(() => ({ data: { role: 'admin' }, error: null })),
    });
    const supabase = { admin: jest.fn(), forUser: forUserFn } as unknown as SupabaseService;
    const svc = new TeamService(supabase, { record: jest.fn() } as any, { get: () => undefined } as any, { send: jest.fn() } as any);
    // ACTOR_ID === TARGET_ID
    await expect(svc.removeMember('tok', BID, ACTOR_ID, ACTOR_ID))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it('removes the member and records an audit event', async () => {
    const audit = { record: jest.fn() };
    const forUserFn = () => ({
      from: () => chain(() => ({ data: { role: 'viewer' }, error: null })),
    });
    const adminFn = () => ({
      from: () => chain(() => ({ data: null, error: null })),
      auth: { admin: { getUserById: jest.fn() } },
      rpc: jest.fn(),
    });
    const supabase = { admin: adminFn, forUser: forUserFn } as unknown as SupabaseService;
    const svc = new TeamService(supabase, audit as any, { get: () => undefined } as any, { send: jest.fn() } as any);
    const result = await svc.removeMember('tok', BID, ACTOR_ID, TARGET_ID);
    expect(result).toMatchObject({ userId: TARGET_ID, removed: true });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'team.remove' }));
  });

  it('throws NotFoundException when target is not a member', async () => {
    const forUserFn = () => ({
      from: () => chain(() => ({ data: null, error: null })),
    });
    const supabase = { admin: jest.fn(), forUser: forUserFn } as unknown as SupabaseService;
    const svc = new TeamService(supabase, { record: jest.fn() } as any, { get: () => undefined } as any, { send: jest.fn() } as any);
    await expect(svc.removeMember('tok', BID, ACTOR_ID, TARGET_ID))
      .rejects.toBeInstanceOf(NotFoundException);
  });
});

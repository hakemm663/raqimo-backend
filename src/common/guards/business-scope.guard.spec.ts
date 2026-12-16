import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { BusinessScopeGuard } from './business-scope.guard';
import { BusinessRole } from '../decorators/roles.decorator';

const BIZ = '11111111-1111-1111-1111-111111111111';

function run(role: BusinessRole, required: BusinessRole[] | undefined) {
  const supabase = {
    forUser: () => ({
      from: () => ({ select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { role }, error: null }) }) }) }) }),
    }),
  } as any;
  const reflector = { getAllAndOverride: () => required } as unknown as Reflector;
  const req: any = { headers: { 'x-business-id': BIZ }, user: { id: 'u', accessToken: 't' } };
  const ctx: any = { switchToHttp: () => ({ getRequest: () => req }), getHandler: () => null, getClass: () => null };
  return new BusinessScopeGuard(supabase, reflector).canActivate(ctx).then((ok) => ({ ok, req }));
}

describe('BusinessScopeGuard roles', () => {
  it('keeps the ladder: accountant passes a viewer route, viewer fails an accountant route', async () => {
    await expect(run('accountant', ['viewer'])).resolves.toMatchObject({ ok: true });
    await expect(run('viewer', ['owner', 'admin', 'accountant'])).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('owner always passes', async () => {
    await expect(run('owner', ['courier'])).resolves.toMatchObject({ ok: true });
  });

  it('employee roles pass only when named', async () => {
    await expect(run('sales', ['viewer', 'sales'])).resolves.toMatchObject({ ok: true });
    await expect(run('sales', ['viewer'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(run('courier', ['viewer', 'sales', 'staff'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(run('staff', ['accountant', 'sales', 'staff'])).resolves.toMatchObject({ ok: true });
  });

  it('a cashier passes exactly where staff does', async () => {
    await expect(run('cashier', ['viewer', 'sales', 'staff'])).resolves.toMatchObject({ ok: true });
    await expect(run('cashier', ['cashier'])).resolves.toMatchObject({ ok: true });
    await expect(run('cashier', ['viewer', 'sales'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(run('cashier', ['admin', 'accountant'])).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('employee roles never climb the ladder', async () => {
    // Listing "admin" must not let a staff member through just because staff has no rank.
    await expect(run('staff', ['admin', 'sales'])).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('stamps the role on the request', async () => {
    const { req } = await run('courier', undefined);
    expect(req.businessRole).toBe('courier');
    expect(req.businessId).toBe(BIZ);
  });
});

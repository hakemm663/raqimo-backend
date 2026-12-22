import { NotFoundException } from '@nestjs/common';
import { LifecycleController } from './lifecycle.controller';
import { fakeDb, eqOf } from './testing/fake-db';

const B = '0b000000-0000-0000-0000-00000000000b';
const D = 'd0000000-0000-0000-0000-0000000000d1';
const user = { id: 'owner-1', accessToken: 'jwt' } as any;

describe('POST /lifecycle/deals/:id/onboard', () => {
  it('checks the deal is visible under the caller JWT, then runs the chain as that actor (K1 re-checks the role)', async () => {
    const { client, log } = fakeDb(() => ({ data: { id: D } }));
    const automation = { onDealWon: jest.fn().mockResolvedValue({ projectId: 'p', projectCreated: true, tasksCreated: 7, fallbacks: 0 }) };
    const ctl = new LifecycleController({} as any, automation as any, { forUser: () => client } as any);
    await expect(ctl.onboard(user, B, D)).resolves.toMatchObject({ tasksCreated: 7 });
    expect(eqOf(log[0], 'business_id')).toBe(B);
    expect(automation.onDealWon).toHaveBeenCalledWith(B, D, { source: 'manual', actorUserId: 'owner-1' });
  });
  it('404s a deal the caller cannot see, without running anything', async () => {
    const { client } = fakeDb(() => ({ data: null }));
    const automation = { onDealWon: jest.fn() };
    const ctl = new LifecycleController({} as any, automation as any, { forUser: () => client } as any);
    await expect(ctl.onboard(user, B, D)).rejects.toBeInstanceOf(NotFoundException);
    expect(automation.onDealWon).not.toHaveBeenCalled();
  });
});

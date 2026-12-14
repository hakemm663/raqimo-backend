import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { WorkService, weekStart } from './work.service';

const B = '02bd3679-918a-4bc4-9508-856f4738a51c';
const T = 'e4000000-0000-0000-0000-000000000001';

/** A chainable PostgREST query double that records every call and resolves to `result`. */
function query(result: any = { data: [], error: null, count: 0 }) {
  const calls: [string, any[]][] = [];
  const q: any = new Proxy({}, {
    get(_t, prop: string) {
      if (prop === 'then') return (res: any, rej: any) => Promise.resolve(result).then(res, rej);
      return (...args: any[]) => { calls.push([prop, args]); return q; };
    },
  });
  return { q, calls };
}

describe('weekStart (Saturday business week)', () => {
  it('maps every weekday to the Saturday that starts its week', () => {
    expect(weekStart('2026-12-12')).toBe('2026-12-12'); // Saturday
    expect(weekStart('2026-12-13')).toBe('2026-12-12'); // Sunday
    expect(weekStart('2026-12-18')).toBe('2026-12-12'); // Friday
    expect(weekStart('2026-12-19')).toBe('2026-12-19'); // next Saturday
  });
});

describe('WorkService.listTasks', () => {
  it('treats done and cancelled as closed and scopes "me" to the caller', async () => {
    const { q, calls } = query();
    const svc = new WorkService({ forUser: () => ({ from: () => q }) } as any);
    await svc.listTasks('t', 'u1', B, { assignee: 'me', due: 'overdue', tag: ' web ', parentTaskId: 'top' } as any);
    expect(calls).toEqual(expect.arrayContaining([
      ['eq', ['assignee_user_id', 'u1']],
      ['is', ['parent_task_id', null]],
      ['contains', ['tags', ['web']]],
      ['not', ['status', 'in', '(done,cancelled)']],
    ]));
  });
});

describe('WorkService.moveTask', () => {
  it('moves through the database RPC and returns the fresh task', async () => {
    const rpc = jest.fn().mockResolvedValue({ data: {}, error: null });
    const { q } = query({ data: { id: T, status: 'review' }, error: null });
    const svc = new WorkService({ forUser: () => ({ from: () => q, rpc }) } as any);
    const out = await svc.moveTask('t', B, T, { status: 'review', index: 2 });
    expect(rpc).toHaveBeenCalledWith('work_move_task', { p_task: T, p_status: 'review', p_index: 2 });
    expect(out).toEqual({ id: T, status: 'review' });
  });
});

describe('WorkService dependencies', () => {
  it('refuses a task waiting on itself before touching the database', async () => {
    const svc = new WorkService({ forUser: () => ({ from: () => { throw new Error('no db'); } }) } as any);
    await expect(svc.addDependency('t', B, T, { dependsOnTaskId: T })).rejects.toBeInstanceOf(BadRequestException);
  });
  it('maps a dependency loop to 409 task_dependency_cycle without leaking SQL', async () => {
    const { q } = query({ data: null, error: { code: 'P0001', message: 'That would make the tasks wait on each other forever.', hint: 'task_dependency_cycle' } });
    const svc = new WorkService({ forUser: () => ({ from: () => q }) } as any);
    const err = await svc.addDependency('t', B, T, { dependsOnTaskId: 'e4000000-0000-0000-0000-000000000002' }).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toEqual(expect.objectContaining({ error: 'task_dependency_cycle' }));
  });
});

describe('WorkService attachments', () => {
  const svc = new WorkService({ forUser: () => ({ from: () => query({ data: { id: 'a' }, error: null }).q }) } as any);
  it.each([
    `other-business/${T}/x.pdf`,
    `${B}/e4000000-0000-0000-0000-000000000002/x.pdf`,
    `${B}/${T}/../../x.pdf`,
    `${B}/${T}/nested/x.pdf`,
  ])('rejects a storage path outside this task: %s', async (storagePath) => {
    await expect(svc.addAttachment('t', B, T, { storagePath, fileName: 'x.pdf', contentType: 'application/pdf' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });
  it('accepts a file in the task folder', async () => {
    await expect(svc.addAttachment('t', B, T, { storagePath: `${B}/${T}/f.pdf`, fileName: ' f.pdf ', contentType: 'application/pdf' }))
      .resolves.toEqual({ id: 'a' });
  });
});

describe('WorkService.importWorkspace', () => {
  it('maps import_forbidden to 403', async () => {
    const rpc = jest.fn().mockResolvedValue({ data: null, error: { code: 'P0001', message: 'Only the owner or an admin can import.', hint: 'import_forbidden' } });
    const svc = new WorkService({ forUser: () => ({ rpc }) } as any);
    await expect(svc.importWorkspace('t', B)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

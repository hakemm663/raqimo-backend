import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenException } from '@nestjs/common';
import { COLLECTION_ACCESS, canReadCollection, canWriteCollection, collectionAccess } from './workspace-collections';
import { WorkspaceService } from './workspace.service';

const MIGRATION = join(__dirname, '../../../supabase/migrations/20261222001200_workspace_collections_rls.sql');

/** Parses the VALUES rows of public.workspace_collection_roles(): ('name', array[...], array[...]). */
function sqlMatrix(): Record<string, { read: string[]; write: string[] }> {
  const sql = readFileSync(MIGRATION, 'utf8');
  const out: Record<string, { read: string[]; write: string[] }> = {};
  const list = (s: string) => s.split(',').map((x) => x.trim().replace(/^'|'$/g, '')).filter(Boolean);
  for (const m of sql.matchAll(/\('([A-Za-z0-9]+)', array\[([^\]]*)\], array\[([^\]]*)\]\)/g)) {
    out[m[1]] = { read: list(m[2]), write: list(m[3]) };
  }
  return out;
}

describe('G2 workspace collection access matrix', () => {
  it('the API copy matches the migration exactly (no drift)', () => {
    const sql = sqlMatrix();
    expect(Object.keys(sql).sort()).toEqual(Object.keys(COLLECTION_ACCESS).sort());
    for (const [name, acc] of Object.entries(COLLECTION_ACCESS)) {
      expect({ name, read: [...acc.read].sort(), write: [...acc.write].sort() })
        .toEqual({ name, read: [...sql[name].read].sort(), write: [...sql[name].write].sort() });
    }
    // Unknown key default in SQL is owner/admin.
    expect(readFileSync(MIGRATION, 'utf8')).toMatch(/where t\.c = p_collection\),\s*array\['owner','admin'\]\);/);
  });

  it('owner/admin everywhere and write is always within read', () => {
    for (const [name, acc] of Object.entries(COLLECTION_ACCESS)) {
      for (const r of ['owner', 'admin'] as const) {
        expect([name, r, canWriteCollection(name, r)]).toEqual([name, r, true]);
      }
      for (const w of acc.write) expect([name, w, acc.read.includes(w)]).toEqual([name, w, true]);
    }
  });

  it('sensitive and unknown collections are owner/admin only', () => {
    for (const c of ['team', 'employees', 'auditEvents', 'aiProviders', 'aiAgents', 'integrations', 'webhooks', 'restConfigs',
      'leaveRequests', 'attendanceRecords', 'geofenceConfig', 'roles', 'projects', 'tasks', 'someFutureKey']) {
      expect(collectionAccess(c)).toEqual({ read: ['owner', 'admin'], write: ['owner', 'admin'] });
      for (const r of ['accountant', 'viewer', 'sales', 'staff', 'courier', 'cashier'] as const) {
        expect([c, r, canReadCollection(c, r)]).toEqual([c, r, false]);
      }
    }
  });

  it('per-role access for the shared collections', () => {
    expect(canReadCollection('leads', 'viewer')).toBe(true);
    expect(canWriteCollection('leads', 'viewer')).toBe(false);
    expect(canWriteCollection('leads', 'sales')).toBe(true);
    expect(canReadCollection('leads', 'staff')).toBe(false);
    expect(canWriteCollection('catalog', 'cashier')).toBe(true); // cashier passes where staff is listed
    expect(canReadCollection('catalog', 'courier')).toBe(false);
    expect(canWriteCollection('deliveries', 'courier')).toBe(true);
    expect(canReadCollection('businessProfile', 'courier')).toBe(true);
    expect(canWriteCollection('businessProfile', 'sales')).toBe(false);
    expect(canReadCollection('leads', null)).toBe(false);
    // Inherited object keys are not collections.
    expect(canReadCollection('toString', 'sales')).toBe(false);
  });
});

describe('G2 WorkspaceService role checks', () => {
  const rows = [
    { collection: 'team', data: [{ email: 'a@b.c' }], version: 3, updated_at: 't' },
    { collection: 'leads', data: [], version: 1, updated_at: 't' },
    { collection: 'businessProfile', data: {}, version: 1, updated_at: 't' },
  ];
  function svc() {
    const rpc = jest.fn().mockResolvedValue({ data: 2, error: null });
    const eq = jest.fn().mockResolvedValue({ data: rows, error: null });
    const db = { from: jest.fn(() => ({ select: () => ({ eq }) })), rpc };
    const supabase: any = { forUser: jest.fn(() => db) };
    return { service: new WorkspaceService(supabase), rpc };
  }

  it('state() drops collections the role may not read (defence in depth over RLS)', async () => {
    const { service } = svc();
    expect(Object.keys((await service.state('t', 'b', 'staff')).collections)).toEqual(['businessProfile']);
    expect(Object.keys((await service.state('t', 'b', 'sales')).collections).sort()).toEqual(['businessProfile', 'leads']);
    expect(Object.keys((await service.state('t', 'b', 'owner')).collections).sort()).toEqual(['businessProfile', 'leads', 'team']);
  });

  it('saveCollection() answers 403 collection_forbidden before touching the DB', async () => {
    const { service, rpc } = svc();
    await expect(service.saveCollection('t', 'b', 'team', { data: [], expectedVersion: 3 } as any, 'sales'))
      .rejects.toBeInstanceOf(ForbiddenException);
    await service.saveCollection('t', 'b', 'team', { data: [], expectedVersion: 3 } as any, 'staff').catch((e) => {
      expect(e.getResponse()).toMatchObject({ code: 'collection_forbidden' });
    });
    expect(rpc).not.toHaveBeenCalled();
    await expect(service.saveCollection('t', 'b', 'leads', { data: [], expectedVersion: 1 } as any, 'sales')).resolves.toEqual({ collection: 'leads', version: 2 });
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});

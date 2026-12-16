import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ProposalsService } from './proposals.service';

const ITEM = { description: 'Web design', quantity: 1, unitPrice: 5000 };
const BQID = 'bb000000-0000-0000-0000-000000000001';
const CID  = 'cc000000-0000-0000-0000-000000000001';

function makeDb(rows: unknown[], count = (rows as unknown[]).length, error: unknown = null) {
  const chain: Record<string, jest.Mock> = {};
  const single = jest.fn().mockResolvedValue({ data: rows[0] ?? null, error });
  const range  = jest.fn().mockResolvedValue({ data: rows, error, count });
  ['eq', 'order', 'or'].forEach((m) => { chain[m] = jest.fn().mockReturnThis(); });
  const select = jest.fn(() => ({ ...chain, single, range }));
  const insert = jest.fn(() => ({ select }));
  const update = jest.fn(() => ({ ...chain, select }));
  const del    = jest.fn(() => ({ ...chain, then: jest.fn().mockResolvedValue({ error: null }) }));
  return { from: jest.fn(() => ({ select, insert, update, delete: del })) };
}

function makeService(rows: unknown[], count?: number) {
  const db = makeDb(rows, count);
  const supabase = { forUser: jest.fn().mockReturnValue(db), admin: jest.fn() } as any;
  const invoices = { create: jest.fn().mockResolvedValue({ id: 'inv-1', total: 5000 }) } as any;
  return new ProposalsService(supabase, invoices);
}

describe('ProposalsService', () => {
  it('list() returns pagination envelope', async () => {
    const svc = makeService([{ id: 'p1', status: 'draft', title: 'Web project', total: 5000 }], 1);
    const result = await svc.list('tok', BQID, { page: 1, limit: 10 });
    expect(result.total).toBe(1);
    expect(result.items).toHaveLength(1);
    expect(result.page).toBe(1);
  });

  it('list() defaults to page 1, limit 20', async () => {
    const svc = makeService([], 0);
    const result = await svc.list('tok', BQID, {});
    expect(result.page).toBe(1);
    expect(result.limit).toBe(20);
  });

  it('list() caps limit at 100', async () => {
    const svc = makeService([], 0);
    const result = await svc.list('tok', BQID, { limit: 999 });
    expect(result.limit).toBe(100);
  });

  it('update() throws BadRequestException on non-editable status', async () => {
    const svc = makeService([{ id: 'p1', status: 'accepted' }]);
    jest.spyOn(svc, 'findOne').mockResolvedValue({ status: 'accepted' } as any);
    await expect(svc.update('tok', BQID, 'p1', { title: 'New title' })).rejects.toThrow(BadRequestException);
  });

  it('remove() throws BadRequestException on non-draft', async () => {
    const svc = makeService([{ id: 'p1', status: 'sent' }]);
    jest.spyOn(svc, 'findOne').mockResolvedValue({ status: 'sent' } as any);
    await expect(svc.remove('tok', BQID, 'p1')).rejects.toThrow(BadRequestException);
  });

  it('convert() throws BadRequestException if not accepted', async () => {
    const svc = makeService([{ id: 'p1', status: 'sent', customer: { id: CID }, line_items: [ITEM], currency: 'EGP', discount: 0 }]);
    jest.spyOn(svc, 'findOne').mockResolvedValue({ status: 'sent', line_items: [], currency: 'EGP', discount: 0 } as any);
    await expect(svc.convert('tok', 'uid', BQID, 'p1')).rejects.toThrow(BadRequestException);
  });

  it('findOne() throws NotFoundException when no data', async () => {
    const db = makeDb([]);
    (db as any).from = jest.fn(() => ({
      select: jest.fn(() => ({ eq: jest.fn().mockReturnThis(), single: jest.fn().mockResolvedValue({ data: null, error: null }) })),
    }));
    const supabase = { forUser: jest.fn().mockReturnValue(db) } as any;
    const svc = new ProposalsService(supabase, {} as any);
    await expect(svc.findOne('tok', BQID, 'p1')).rejects.toThrow(NotFoundException);
  });
});

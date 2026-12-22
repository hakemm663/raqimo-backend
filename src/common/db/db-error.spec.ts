import { ConflictException, ForbiddenException, BadRequestException, NotFoundException } from '@nestjs/common';
import { dbError, ilikeAny, searchTerm } from './db-error';

describe('dbError — never leaks database internals', () => {
  it('passes our own business-rule messages through with a stable code', () => {
    const e = dbError({ code: 'P0001', hint: 'invoice_has_payments', message: 'Remove the payments before voiding it.' });
    expect(e).toBeInstanceOf(ConflictException);
    expect((e.getResponse() as any).error).toBe('invoice_has_payments');
    expect((e.getResponse() as any).message).toContain('Remove the payments');
  });

  it('maps the free-plan backstop to 403', () => {
    expect(dbError({ code: 'P0001', hint: 'free_plan_limit', message: 'x' })).toBeInstanceOf(ForbiddenException);
  });

  it('refuses a business type change and a second business with 403 and the database message', () => {
    const e = dbError({ code: 'P0001', hint: 'business_type_locked', message: 'Your business type was set when you signed up.' });
    expect(e).toBeInstanceOf(ForbiddenException);
    expect(e.getResponse()).toEqual({ message: 'Your business type was set when you signed up.', error: 'business_type_locked' });
    expect(dbError({ code: 'P0001', hint: 'business_limit', message: 'x' })).toBeInstanceOf(ForbiddenException);
  });

  it('hides raw SQL / schema text for unknown errors', () => {
    const e = dbError({ code: '42P01', message: 'relation "public.secret_table" does not exist' });
    expect(e).toBeInstanceOf(BadRequestException);
    expect(JSON.stringify(e.getResponse())).not.toContain('secret_table');
  });

  it('maps RLS denial, not-found and unique violations', () => {
    expect(dbError({ code: '42501', message: 'new row violates row-level security policy for table "invoices"' })).toBeInstanceOf(ForbiddenException);
    expect(dbError({ code: 'PGRST116', message: 'x' })).toBeInstanceOf(NotFoundException);
    expect(dbError({ code: '23505', message: 'duplicate key value violates unique constraint "x_key"' })).toBeInstanceOf(ConflictException);
  });
});

describe('searchTerm — PostgREST filter injection', () => {
  it('strips filter syntax so a search cannot add its own clauses', () => {
    expect(searchTerm('x%,status.eq.paid')).toBe('x status.eq.paid'.replace(',', ' ').replace('%', ''));
    const t = searchTerm('a),or(status.eq.void')!;
    expect(t).not.toMatch(/[,()]/);
  });
  it('keeps Arabic and normal words', () => {
    expect(searchTerm('  فاطمة   عامر ')).toBe('فاطمة عامر');
    expect(searchTerm('INV-2026-0007')).toBe('INV-2026-0007');
  });
  it('returns null for nothing searchable', () => {
    expect(searchTerm('%%,,()')).toBeNull();
    expect(searchTerm(undefined)).toBeNull();
  });
  it('builds an or() list', () => {
    expect(ilikeAny(['name', 'phone'], 'mona')).toBe('name.ilike.*mona*,phone.ilike.*mona*');
  });
});

describe('dbError — the database did not answer', () => {
  it('maps a client timeout or dropped connection to a retryable 503, not a 400', () => {
    for (const message of ['TimeoutError: The operation was aborted due to timeout', 'TypeError: fetch failed', 'AbortError: aborted']) {
      const e = dbError({ message, code: '' });
      expect(e.getStatus()).toBe(503);
      expect((e.getResponse() as any).error).toBe('db_timeout');
    }
  });
});

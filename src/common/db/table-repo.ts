import { NotFoundException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { dbError, ilikeAny, searchTerm } from './db-error';

export interface ListOptions {
  select?: string;
  /** Exact-match filters; undefined values are skipped, null means IS NULL. */
  eq?: Record<string, string | number | boolean | null | undefined>;
  order?: { column: string; ascending?: boolean; nullsFirst?: boolean };
  limit?: number;
  offset?: number;
  search?: { raw?: string; columns: string[] };
  /** Extra filter hook for ranges etc. (never interpolate user input into .or()). */
  refine?: (q: any) => any;
}

/**
 * Business-scoped table access through the caller's JWT. RLS stays the
 * authority on what a role may see or change; this only removes the
 * repetition (scoping by business_id, pagination, safe search, dbError).
 */
export class TableRepo {
  constructor(
    private readonly db: SupabaseClient,
    private readonly table: string,
    private readonly businessId: string,
    private readonly notFound = 'Not found.',
  ) {}

  async list(o: ListOptions = {}) {
    const limit = o.limit ?? 50;
    const offset = o.offset ?? 0;
    let q: any = this.db.from(this.table).select(o.select ?? '*', { count: 'exact' }).eq('business_id', this.businessId);
    for (const [k, v] of Object.entries(o.eq ?? {})) {
      if (v === undefined) continue;
      q = v === null ? q.is(k, null) : q.eq(k, v);
    }
    const term = searchTerm(o.search?.raw);
    if (term && o.search) q = q.or(ilikeAny(o.search.columns, term));
    if (o.refine) q = o.refine(q);
    if (o.order) q = q.order(o.order.column, { ascending: o.order.ascending ?? true, nullsFirst: o.order.nullsFirst });
    q = q.range(offset, offset + limit - 1);
    const { data, error, count } = await q;
    if (error) throw dbError(error);
    return { data: data ?? [], pagination: { total: count ?? 0, limit, offset } };
  }

  async get(id: string, select = '*') {
    const { data, error } = await this.db.from(this.table).select(select)
      .eq('business_id', this.businessId).eq('id', id).maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException(this.notFound);
    return data as any;
  }

  async insert(row: Record<string, unknown>, select = '*') {
    const { data, error } = await this.db.from(this.table)
      .insert({ ...row, business_id: this.businessId }).select(select).single();
    if (error) throw dbError(error);
    return data as any;
  }

  async update(id: string, patch: Record<string, unknown>, select = '*') {
    if (!Object.keys(patch).length) return this.get(id, select);
    const { data, error } = await this.db.from(this.table).update(patch)
      .eq('business_id', this.businessId).eq('id', id).select(select).maybeSingle();
    if (error) throw dbError(error);
    // No row back = not found OR not visible/editable for this role (RLS).
    if (!data) throw new NotFoundException(this.notFound);
    return data as any;
  }

  async remove(id: string) {
    const { data, error } = await this.db.from(this.table).delete()
      .eq('business_id', this.businessId).eq('id', id).select('id');
    if (error) throw dbError(error);
    if (!data?.length) throw new NotFoundException(this.notFound);
    return { id, deleted: true };
  }
}

/** Maps camelCase DTO keys to snake_case columns; '' becomes null; undefined is skipped. */
export function toColumns<T extends object>(dto: T, map: Partial<Record<keyof T, string>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, col] of Object.entries(map) as [keyof T, string][]) {
    const v = (dto as any)[key];
    if (v === undefined) continue;
    out[col] = typeof v === 'string' && v.trim() === '' ? null : typeof v === 'string' ? v.trim() : v;
  }
  return out;
}

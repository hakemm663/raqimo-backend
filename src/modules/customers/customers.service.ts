import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { CreateCustomerDto, LIFECYCLE_STAGES, ListCustomersDto, UpdateCustomerDto } from './customers.dto';
import { dbError, ilikeAny, searchTerm } from '../../common/db/db-error';
import { randomBytes } from 'node:crypto';

/** Optional text fields: a blank value clears the column (NULL), so editing a
 *  customer can remove a phone/address instead of storing ''. */
const blank = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? null : v);
const toRow = (d: Partial<CreateCustomerDto>) => {
  const r: Record<string, unknown> = {};
  if (d.name !== undefined) r.name = d.name.trim();
  if (d.nameAr !== undefined) r.name_ar = blank(d.nameAr);
  if (d.phone !== undefined) r.phone = blank(d.phone);
  if (d.email !== undefined) r.email = blank(d.email);
  if (d.company !== undefined) r.company = blank(d.company);
  if (d.address !== undefined) r.address = blank(d.address);
  if (d.taxNumber !== undefined) r.tax_number = blank(d.taxNumber);
  if (d.currency !== undefined) r.currency = d.currency;
  if (d.notes !== undefined) r.notes = blank(d.notes);
  if (d.lifecycleStage !== undefined) r.lifecycle_stage = d.lifecycleStage;
  if (d.source !== undefined) r.source = blank(d.source);
  if (d.ownerUserId !== undefined) r.owner_user_id = d.ownerUserId;
  if (d.tags !== undefined) r.tags = d.tags.map((t) => t.trim()).filter(Boolean);
  if (d.companyId !== undefined) r.company_id = d.companyId;
  if (d.jobTitle !== undefined) r.job_title = blank(d.jobTitle);
  if (d.leadStatus !== undefined) r.lead_status = d.leadStatus;
  if (d.estimatedValue !== undefined) r.estimated_value = d.estimatedValue;
  if (d.paymentReminders !== undefined) r.payment_reminders = d.paymentReminders;
  return r;
};

@Injectable()
export class CustomersService {
  constructor(private readonly supabase: SupabaseService) {}

  async list(token: string, businessId: string, q: ListCustomersDto) {
    const db = this.supabase.forUser(token);
    const limit = q.limit ?? 50;
    const offset = q.offset ?? (q.page ? (q.page - 1) * limit : 0);
    const order = q.sort === 'recent' ? { col: 'created_at', asc: false } : q.sort === 'value' ? { col: 'estimated_value', asc: false }
      : q.sort === 'score' ? { col: 'lead_score', asc: false } : { col: 'name', asc: true };
    let query = db.from('customers').select('*, company_ref:companies(id, name)', { count: 'exact' })
      .eq('business_id', businessId).order(order.col, { ascending: order.asc, nullsFirst: false }).range(offset, offset + limit - 1);
    if (q.stage) query = query.eq('lifecycle_stage', q.stage);
    const stages = (q.stages ?? '').split(',').map((x) => x.trim()).filter((x) => (LIFECYCLE_STAGES as readonly string[]).includes(x));
    if (stages.length) query = query.in('lifecycle_stage', stages);
    if (q.leadStatus) query = query.eq('lead_status', q.leadStatus);
    if (q.band) query = query.eq('lead_score_band', q.band);
    if (q.source) query = query.eq('source', q.source);
    if (q.companyId) query = query.eq('company_id', q.companyId);
    if (q.ownerUserId) query = query.eq('owner_user_id', q.ownerUserId);
    const term = searchTerm(q.search);
    if (term) query = query.or(ilikeAny(['name', 'name_ar', 'phone', 'email', 'company'], term));
    const [{ data, error, count }, balances] = await Promise.all([
      query,
      db.rpc('customer_balances', { p_business_id: businessId }),
    ]);
    if (error) throw dbError(error);
    if (balances.error) throw dbError(balances.error);
    const byId = new Map((balances.data ?? []).map((b: any) => [b.customer_id, b]));
    const rows = (data ?? []).map((c: any) => {
      const b: any = byId.get(c.id);
      return {
        ...c,
        total_invoiced: Number(b?.invoiced ?? 0),
        total_paid: Number(b?.paid ?? 0),
        outstanding_balance: Number(b?.outstanding ?? 0),
        open_invoices: Number(b?.open_invoices ?? 0),
        overdue_invoices: Number(b?.overdue_invoices ?? 0),
        last_invoice_date: b?.last_invoice_date ?? null,
      };
    });
    return { data: rows, pagination: { total: count ?? 0, limit, offset } };
  }

  async findOne(token: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db.from('customers').select('*')
      .eq('business_id', businessId).eq('id', id).maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Customer not found.');
    return data;
  }

  /** Balance a customer owes, derived from invoices — never stored. */
  async statement(token: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const customer = await this.findOne(token, businessId, id);
    const { data, error } = await db.from('invoices')
      .select('id, invoice_number, issue_date, due_date, status, total, amount_paid, currency')
      .eq('business_id', businessId).eq('customer_id', id)
      .neq('status', 'void').order('issue_date', { ascending: false });
    if (error) throw dbError(error);

    const all = data ?? [];
    // Drafts are not owed money yet; totals cover issued invoices only.
    const invoices = all.filter((i) => i.status !== 'draft');
    const totalInvoiced = invoices.reduce((s, i) => s + Number(i.total), 0);
    const totalPaid = invoices.reduce((s, i) => s + Number(i.amount_paid), 0);
    return {
      customer,
      totals: {
        invoiced: Number(totalInvoiced.toFixed(2)),
        collected: Number(totalPaid.toFixed(2)),
        outstanding: Number((totalInvoiced - totalPaid).toFixed(2)),
        invoice_count: invoices.length,
        overdue_count: invoices.filter((i) => i.status === 'overdue').length,
      },
      invoices: all.map((i) => ({ ...i, balance_due: Number(Math.max(Number(i.total) - Number(i.amount_paid), 0).toFixed(2)) })),
    };
  }

  /** Short, unique-per-business reference (e.g. C-3F9A1C). Count-based codes
   *  collided after a deletion ("CUST-0004 already used"). */
  private newCode() {
    return `C-${randomBytes(3).toString('hex').toUpperCase()}`;
  }

  async create(token: string, businessId: string, dto: CreateCustomerDto) {
    const db = this.supabase.forUser(token);
    // Retry on the (very unlikely) collision of a generated code.
    for (let attempt = 0; attempt < 3; attempt++) {
      const code = dto.code ?? this.newCode();
      const { data, error } = await db.from('customers')
        .insert({ ...toRow(dto), business_id: businessId, code }).select('*').single();
      if (!error) return data;
      if (error.code === '23505') {
        if (dto.code) throw new BadRequestException(`Customer code "${code}" is already used in this business.`);
        continue;
      }
      throw dbError(error);
    }
    throw new BadRequestException('Could not create the customer. Please try again.');
  }

  async update(token: string, businessId: string, id: string, dto: UpdateCustomerDto) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db.from('customers').update(toRow(dto))
      .eq('business_id', businessId).eq('id', id).select('*').maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Customer not found.');
    return data;
  }

  async remove(token: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    await this.findOne(token, businessId, id);
    const { count } = await db.from('invoices')
      .select('id', { count: 'exact', head: true }).eq('business_id', businessId).eq('customer_id', id);
    if ((count ?? 0) > 0) {
      throw new BadRequestException('This customer has invoices and cannot be deleted. Their history has to stay auditable.');
    }
    const { error } = await db.from('customers').delete().eq('business_id', businessId).eq('id', id);
    if (error) throw dbError(error);
    return { id, deleted: true };
  }
}

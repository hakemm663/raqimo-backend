import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { CreateCustomerDto, ListCustomersDto, UpdateCustomerDto } from './customers.dto';

const toRow = (d: Partial<CreateCustomerDto>) => {
  const r: Record<string, unknown> = {};
  if (d.name !== undefined) r.name = d.name;
  if (d.nameAr !== undefined) r.name_ar = d.nameAr;
  if (d.phone !== undefined) r.phone = d.phone;
  if (d.email !== undefined) r.email = d.email;
  if (d.company !== undefined) r.company = d.company;
  if (d.address !== undefined) r.address = d.address;
  if (d.taxNumber !== undefined) r.tax_number = d.taxNumber;
  if (d.currency !== undefined) r.currency = d.currency;
  if (d.notes !== undefined) r.notes = d.notes;
  return r;
};

@Injectable()
export class CustomersService {
  constructor(private readonly supabase: SupabaseService) {}

  async list(token: string, businessId: string, q: ListCustomersDto) {
    const db = this.supabase.forUser(token);
    const limit = q.limit ?? 50;
    const offset = q.offset ?? (q.page ? (q.page - 1) * limit : 0);
    let query = db.from('customers').select('*', { count: 'exact' })
      .eq('business_id', businessId).order('name').range(offset, offset + limit - 1);
    if (q.search) query = query.or(`name.ilike.%${q.search}%,name_ar.ilike.%${q.search}%,phone.ilike.%${q.search}%`);
    const { data, error, count } = await query;
    if (error) throw new BadRequestException(error.message);
    return { data, pagination: { total: count ?? 0, limit, offset } };
  }

  async findOne(token: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db.from('customers').select('*')
      .eq('business_id', businessId).eq('id', id).maybeSingle();
    if (error) throw new BadRequestException(error.message);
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
    if (error) throw new BadRequestException(error.message);

    const invoices = data ?? [];
    const totalInvoiced = invoices.reduce((s, i) => s + Number(i.total), 0);
    const totalPaid = invoices.reduce((s, i) => s + Number(i.amount_paid), 0);
    return {
      customer,
      totals: {
        invoiced: Number(totalInvoiced.toFixed(2)),
        collected: Number(totalPaid.toFixed(2)),
        outstanding: Number((totalInvoiced - totalPaid).toFixed(2)),
        invoice_count: invoices.length,
      },
      invoices,
    };
  }

  private async nextCode(db: ReturnType<SupabaseService['forUser']>, businessId: string) {
    const { count } = await db.from('customers')
      .select('id', { count: 'exact', head: true }).eq('business_id', businessId);
    return `CUST-${String((count ?? 0) + 1).padStart(4, '0')}`;
  }

  async create(token: string, businessId: string, dto: CreateCustomerDto) {
    const db = this.supabase.forUser(token);
    const code = dto.code ?? (await this.nextCode(db, businessId));
    const { data, error } = await db.from('customers')
      .insert({ ...toRow(dto), business_id: businessId, code }).select('*').single();
    if (error) {
      if (error.code === '23505') throw new BadRequestException(`Customer code "${code}" is already used in this business.`);
      throw new BadRequestException(error.message);
    }
    return data;
  }

  async update(token: string, businessId: string, id: string, dto: UpdateCustomerDto) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db.from('customers').update(toRow(dto))
      .eq('business_id', businessId).eq('id', id).select('*').maybeSingle();
    if (error) throw new BadRequestException(error.message);
    if (!data) throw new NotFoundException('Customer not found.');
    return data;
  }

  async remove(token: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const { count } = await db.from('invoices')
      .select('id', { count: 'exact', head: true }).eq('customer_id', id);
    if ((count ?? 0) > 0) {
      throw new BadRequestException('This customer has invoices and cannot be deleted. Their history has to stay auditable.');
    }
    const { error } = await db.from('customers').delete().eq('business_id', businessId).eq('id', id);
    if (error) throw new BadRequestException(error.message);
    return { id, deleted: true };
  }
}

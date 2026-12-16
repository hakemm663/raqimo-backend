import { Injectable } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { TableRepo, toColumns } from '../../common/db/table-repo';
import { CreateRecurringInvoiceDto, ListRecurringInvoicesDto, UpdateRecurringInvoiceDto } from './recurring-invoices.dto';
import { InvoiceItemDto } from './invoices.dto';

const COLS = {
  customerId: 'customer_id', name: 'name', frequency: 'frequency', intervalCount: 'interval_count', startDate: 'start_date',
  endDate: 'end_date', maxOccurrences: 'max_occurrences', issueAs: 'issue_as', dueDays: 'due_days', currency: 'currency',
  vatRate: 'vat_rate', discountAmount: 'discount_amount', notes: 'notes', status: 'status',
} as const;
const SELECT = '*, customer:customers(id, name, email, phone)';

/** Recurring invoice schedules. The database validates them and the daily job issues the invoices. */
@Injectable()
export class RecurringInvoicesService {
  constructor(private readonly supabase: SupabaseService) {}

  private repo(token: string, b: string) { return new TableRepo(this.supabase.forUser(token), 'recurring_invoices', b, 'Recurring invoice not found.'); }

  static items(items: InvoiceItemDto[]) {
    return items.map((i) => ({
      product_id: i.productId ?? null, description: i.description.trim(), description_ar: i.descriptionAr?.trim() || null,
      quantity: i.quantity, unit_price: i.unitPrice, cost_price: i.costPrice ?? null,
    }));
  }

  list(token: string, b: string, q: ListRecurringInvoicesDto) {
    return this.repo(token, b).list({
      select: SELECT, eq: { status: q.status, customer_id: q.customerId },
      search: { raw: q.search, columns: ['name'] },
      order: { column: 'next_run_date', ascending: true }, limit: q.limit, offset: q.offset,
    });
  }

  async get(token: string, b: string, id: string) {
    const row = await this.repo(token, b).get(id, SELECT);
    const { data: invoices } = await this.supabase.forUser(token).from('invoices')
      .select('id, invoice_number, status, total, currency, issue_date, due_date, recurring_period')
      .eq('business_id', b).eq('recurring_id', id).order('recurring_period', { ascending: false }).limit(24);
    return { ...row, invoices: invoices ?? [] };
  }

  create(token: string, b: string, dto: CreateRecurringInvoiceDto) {
    return this.repo(token, b).insert({ ...toColumns(dto, COLS), items: RecurringInvoicesService.items(dto.items) }, SELECT);
  }

  update(token: string, b: string, id: string, dto: UpdateRecurringInvoiceDto) {
    const patch: Record<string, unknown> = toColumns(dto, COLS);
    if (dto.items) patch.items = RecurringInvoicesService.items(dto.items);
    return this.repo(token, b).update(id, patch, SELECT);
  }

  remove(token: string, b: string, id: string) { return this.repo(token, b).remove(id); }
}

import { Injectable } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { TableRepo, toColumns } from '../../common/db/table-repo';
import type { CreateRecurringExpenseDto, UpdateRecurringExpenseDto } from './recurring-expenses.dto';

const COLS = {
  name: 'name', category: 'category', amount: 'amount', frequency: 'frequency', startDate: 'start_date', endDate: 'end_date',
  remindDays: 'remind_days', status: 'status',
} as const;

/** What one cost comes to in an average month, so a weekly and a yearly one can be added up. */
export function perMonth(amount: number, frequency: string): number {
  const factor = frequency === 'weekly' ? 52 / 12 : frequency === 'quarterly' ? 1 / 3 : frequency === 'yearly' ? 1 / 12 : 1;
  return Math.round(amount * factor * 100) / 100;
}

/** Rent, electricity, subscriptions. The database validates them, records each due period and sends reminders. */
@Injectable()
export class RecurringExpensesService {
  constructor(private readonly supabase: SupabaseService) {}

  private repo(token: string, b: string) { return new TableRepo(this.supabase.forUser(token), 'recurring_expenses', b, 'Regular cost not found.'); }

  async list(token: string, b: string) {
    const page = await this.repo(token, b).list({ order: { column: 'next_run_date', ascending: true }, limit: 100 });
    const rows = (page.data ?? []) as { amount: number | string; frequency: string; status: string }[];
    const monthlyTotal = rows.filter((r) => r.status === 'active').reduce((s, r) => s + perMonth(Number(r.amount), r.frequency), 0);
    return { items: rows, monthlyTotal: Math.round(monthlyTotal * 100) / 100 };
  }

  create(token: string, b: string, dto: CreateRecurringExpenseDto) { return this.repo(token, b).insert(toColumns(dto, COLS)); }
  update(token: string, b: string, id: string, dto: UpdateRecurringExpenseDto) { return this.repo(token, b).update(id, toColumns(dto, COLS)); }
  remove(token: string, b: string, id: string) { return this.repo(token, b).remove(id); }
}

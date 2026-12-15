import { Injectable } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { dbError } from '../../common/db/db-error';
import { TableRepo, toColumns } from '../../common/db/table-repo';
import { CreateBudgetDto, UpdateBudgetDto } from './expense-budgets.dto';

const COLS = { category: 'category', amount: 'amount', alertPct: 'alert_pct', active: 'active' } as const;

/** Monthly expense budgets; status and alerts are computed in Postgres. */
@Injectable()
export class ExpenseBudgetsService {
  constructor(private readonly supabase: SupabaseService) {}

  private repo(token: string, b: string) { return new TableRepo(this.supabase.forUser(token), 'expense_budgets', b, 'Budget not found.'); }

  async status(token: string, b: string, month?: string) {
    const { data, error } = await this.supabase.forUser(token).rpc('expense_budget_status', { p_business_id: b, p_month: month ?? null });
    if (error) throw dbError(error);
    return data;
  }

  create(token: string, b: string, dto: CreateBudgetDto) { return this.repo(token, b).insert(toColumns(dto, COLS)); }
  update(token: string, b: string, id: string, dto: UpdateBudgetDto) { return this.repo(token, b).update(id, toColumns(dto, COLS)); }
  remove(token: string, b: string, id: string) { return this.repo(token, b).remove(id); }
}

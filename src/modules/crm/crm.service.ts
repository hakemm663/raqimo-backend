import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { TableRepo, toColumns } from '../../common/db/table-repo';
import { dbError } from '../../common/db/db-error';
import { businessToday, addDays } from '../../common/time/business-date';
import { InvoicesService } from '../invoices/invoices.service';
import {
  CreateActivityDto, CreateDealDto, DEAL_STAGES, DealInvoiceDto, ListActivitiesDto, ListDealsDto, MoveDealDto,
  UpdateActivityDto, UpdateDealDto,
} from './crm.dto';

const DEAL_COLS = {
  title: 'title', customerId: 'customer_id', value: 'value', currency: 'currency_code', stage: 'stage',
  probability: 'probability', expectedClose: 'expected_close', source: 'source', ownerUserId: 'owner_user_id',
  lostReason: 'lost_reason',
} as const;
const ACTIVITY_COLS = {
  title: 'title', kind: 'kind', body: 'body', customerId: 'customer_id', dealId: 'deal_id', dueAt: 'due_at',
  assigneeUserId: 'assignee_user_id',
} as const;
const DEAL_SELECT = '*, customer:customers(id, name, phone, lifecycle_stage)';

/** Leads → deals → won → invoice. Activities are the follow-ups around them. */
@Injectable()
export class CrmService {
  constructor(private readonly supabase: SupabaseService, private readonly invoices: InvoicesService) {}

  private deals(token: string, b: string) { return new TableRepo(this.supabase.forUser(token), 'deals', b, 'Deal not found.'); }
  private activities(token: string, b: string) { return new TableRepo(this.supabase.forUser(token), 'activities', b, 'Activity not found.'); }

  listDeals(token: string, b: string, q: ListDealsDto) {
    return this.deals(token, b).list({
      select: DEAL_SELECT,
      eq: { stage: q.stage, customer_id: q.customerId, owner_user_id: q.ownerUserId },
      search: { raw: q.search, columns: ['title', 'source'] },
      order: { column: 'updated_at', ascending: false },
      limit: q.limit, offset: q.offset,
    });
  }

  getDeal(token: string, b: string, id: string) { return this.deals(token, b).get(id, DEAL_SELECT); }

  createDeal(token: string, userId: string, b: string, dto: CreateDealDto) {
    return this.deals(token, b).insert({ owner_user_id: userId, ...toColumns(dto, DEAL_COLS) }, DEAL_SELECT);
  }

  updateDeal(token: string, b: string, id: string, dto: UpdateDealDto) {
    return this.deals(token, b).update(id, toColumns(dto, DEAL_COLS), DEAL_SELECT);
  }

  async moveDeal(token: string, b: string, id: string, dto: MoveDealDto) {
    if (dto.stage === 'lost' && !dto.lostReason?.trim()) {
      throw new BadRequestException('Add a short reason when marking a deal as lost — it shows up in your sales insights.');
    }
    const patch: Record<string, unknown> = { stage: dto.stage };
    if (dto.stage === 'lost') patch.lost_reason = dto.lostReason!.trim();
    const deal = await this.deals(token, b).update(id, patch, DEAL_SELECT);
    // A won deal turns its lead into a customer.
    if (dto.stage === 'won' && deal.customer_id) {
      await this.supabase.forUser(token).from('customers').update({ lifecycle_stage: 'customer' })
        .eq('business_id', b).eq('id', deal.customer_id).in('lifecycle_stage', ['lead', 'prospect']);
    }
    return deal;
  }

  removeDeal(token: string, b: string, id: string) { return this.deals(token, b).remove(id); }

  /** Pipeline board: count + value per stage, weighted forecast, win rate. */
  async pipeline(token: string, b: string) {
    const { data, error } = await this.supabase.forUser(token).from('deals')
      .select('stage, value, probability, currency_code').eq('business_id', b);
    if (error) throw dbError(error);
    const stages = DEAL_STAGES.map((stage) => ({ stage, count: 0, value: 0 }));
    let weighted = 0;
    for (const d of data ?? []) {
      const s = stages.find((x) => x.stage === d.stage)!;
      s.count += 1; s.value += Number(d.value);
      if (d.stage !== 'won' && d.stage !== 'lost') weighted += Number(d.value) * (Number(d.probability) / 100);
    }
    const won = stages.find((s) => s.stage === 'won')!.count;
    const lost = stages.find((s) => s.stage === 'lost')!.count;
    const round = (n: number) => Number(n.toFixed(2));
    return {
      stages: stages.map((s) => ({ ...s, value: round(s.value) })),
      openValue: round(stages.filter((s) => s.stage !== 'won' && s.stage !== 'lost').reduce((a, s) => a + s.value, 0)),
      weightedForecast: round(weighted),
      winRate: won + lost ? round((won / (won + lost)) * 100) : null,
    };
  }

  /** Bill a won deal: one invoice line for the agreed value, linked back to the deal. */
  async invoiceDeal(token: string, userId: string, b: string, id: string, dto: DealInvoiceDto) {
    const deal = await this.getDeal(token, b, id);
    if (deal.stage !== 'won') throw new BadRequestException('Only a won deal can be invoiced. Mark it as won first.');
    if (deal.invoice_id) throw new ConflictException('This deal already has an invoice.');
    if (!deal.customer_id) throw new BadRequestException('Link the deal to a customer before invoicing it.');
    if (Number(deal.value) <= 0) throw new BadRequestException('Set the deal value before invoicing it.');
    const invoice = await this.invoices.create(token, userId, b, {
      customerId: deal.customer_id,
      status: dto.status ?? 'sent',
      currency: deal.currency_code,
      dueDate: dto.dueDate ?? addDays(businessToday(), 14),
      items: [{ description: deal.title, quantity: 1, unitPrice: Number(deal.value) }],
    } as any);
    await this.deals(token, b).update(id, { invoice_id: invoice.id });
    return { deal: { ...deal, invoice_id: invoice.id }, invoice };
  }

  listActivities(token: string, userId: string, b: string, q: ListActivitiesDto) {
    const now = new Date().toISOString();
    const state = q.state ?? 'open';
    return this.activities(token, b).list({
      select: '*, customer:customers(id, name), deal:deals(id, title)',
      eq: { customer_id: q.customerId, deal_id: q.dealId, assignee_user_id: q.assignee === 'me' ? userId : undefined },
      search: { raw: q.search, columns: ['title', 'body'] },
      refine: (x) => state === 'done' ? x.not('done_at', 'is', null)
        : state === 'open' ? x.is('done_at', null)
        : state === 'overdue' ? x.is('done_at', null).lt('due_at', now)
        : x,
      order: { column: 'due_at', ascending: true, nullsFirst: false },
      limit: q.limit, offset: q.offset,
    });
  }

  createActivity(token: string, userId: string, b: string, dto: CreateActivityDto) {
    return this.activities(token, b).insert({ assignee_user_id: userId, ...toColumns(dto, ACTIVITY_COLS) });
  }

  updateActivity(token: string, b: string, id: string, dto: UpdateActivityDto) {
    const patch = toColumns(dto, ACTIVITY_COLS);
    if (dto.done !== undefined) patch.done_at = dto.done ? new Date().toISOString() : null;
    return this.activities(token, b).update(id, patch);
  }

  removeActivity(token: string, b: string, id: string) { return this.activities(token, b).remove(id); }
}

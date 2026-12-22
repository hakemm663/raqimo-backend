import { BadRequestException, ConflictException, Injectable, Optional } from '@nestjs/common';
import { vatInclusiveLines } from './vat-inclusive';
import { SupabaseService } from '../../supabase/supabase.service';
import { TableRepo, toColumns } from '../../common/db/table-repo';
import { dbError } from '../../common/db/db-error';
import { businessToday, addDays } from '../../common/time/business-date';

/** UTC bounds of a Cairo calendar day (Egypt has no DST since 2023 → +02/+03 handled by Intl). */
export function cairoDayBounds(day: string) {
  const off = (d: Date) => {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Cairo', timeZoneName: 'longOffset' }).formatToParts(d).find((x) => x.type === 'timeZoneName')?.value ?? 'GMT+02:00';
    const m = /GMT([+-])(\d{2}):(\d{2})/.exec(p); return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 120;
  };
  const noon = new Date(`${day}T12:00:00Z`);
  const start = new Date(Date.parse(`${day}T00:00:00Z`) - off(noon) * 60000);
  return { start: start.toISOString(), end: new Date(start.getTime() + 86400000).toISOString() };
}
import { InvoicesService } from '../invoices/invoices.service';
import { AutomationService } from '../lifecycle/automation.service';
import { reportError } from '../../config/error-reporter';
import {
  CompanyDto, ConvertLeadDto, ListCompaniesDto, UpdateCompanyDto,
  CreateActivityDto, CreateDealDto, DEAL_STAGES, DealInvoiceDto, DealProjectDto, ListActivitiesDto, ListDealsDto, MoveDealDto,
  UpdateActivityDto, UpdateDealDto,
} from './crm.dto';

const DEAL_COLS = {
  title: 'title', customerId: 'customer_id', value: 'value', currency: 'currency_code', stage: 'stage',
  probability: 'probability', expectedClose: 'expected_close', source: 'source', ownerUserId: 'owner_user_id',
  lostReason: 'lost_reason', companyId: 'company_id',
} as const;
const COMPANY_COLS = {
  name: 'name', industry: 'industry', website: 'website', phone: 'phone', email: 'email', city: 'city', notes: 'notes',
  ownerUserId: 'owner_user_id',
} as const;
const ACTIVITY_COLS = {
  title: 'title', kind: 'kind', body: 'body', customerId: 'customer_id', dealId: 'deal_id', dueAt: 'due_at',
  assigneeUserId: 'assignee_user_id', companyId: 'company_id',
} as const;
const DEAL_SELECT = '*, customer:customers(id, name, phone, email, lifecycle_stage), company:companies(id, name)';
const ACTIVITY_SELECT = '*, customer:customers(id, name, phone, lifecycle_stage), deal:deals(id, title, stage), company:companies(id, name)';

/** Leads → deals → won → invoice. Activities are the follow-ups around them. */
@Injectable()
export class CrmService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly invoices: InvoicesService,
    @Optional() private readonly automation?: AutomationService,
  ) {}

  /**
   * A deal just became won: start the onboarding chain (project → template tasks →
   * smart assignment → notifications). Awaited so the response already shows the
   * project, but never fails the stage change itself.
   */
  private async afterWon(b: string, dealId: string, userId: string | null) {
    if (!this.automation) return null;
    try {
      return await this.automation.onDealWon(b, dealId, { source: 'deal_won', actorUserId: userId });
    } catch (e) {
      reportError('crm.afterWon', e);
      return null;
    }
  }

  /** RLS-scoped read of lead_qualifications for one lead (customer). Missing table → available:false, never 500. */
  async leadQualification(token: string, b: string, customerId: string) {
    const { data, error } = await this.supabase.forUser(token).from('lead_qualifications')
      .select('customer_id, deal_id, answers, fit, fit_score, stage, next_action, missing_questions, recommended_offer, source, updated_at')
      .eq('business_id', b).eq('customer_id', customerId).maybeSingle();
    if (error) {
      if (error.code === '42P01' || error.code === 'PGRST205') return { available: false, qualification: null };
      throw new BadRequestException('Could not load the qualification.');
    }
    return { available: true, qualification: data ?? null };
  }

  private deals(token: string, b: string) { return new TableRepo(this.supabase.forUser(token), 'deals', b, 'Deal not found.'); }
  private activities(token: string, b: string) { return new TableRepo(this.supabase.forUser(token), 'activities', b, 'Activity not found.'); }
  private companies(token: string, b: string) { return new TableRepo(this.supabase.forUser(token), 'companies', b, 'Company not found.'); }

  /** Everything a sales owner needs this morning, computed in Postgres. */
  async overview(token: string, b: string) {
    const { data, error } = await this.supabase.forUser(token).rpc('crm_overview', { p_business_id: b });
    if (error) throw dbError(error);
    return data;
  }

  /** Qualify a lead: link/create its company, optionally open a deal (one transaction). */
  async convertLead(token: string, b: string, id: string, dto: ConvertLeadDto) {
    const { data, error } = await this.supabase.forUser(token).rpc('crm_convert_lead', {
      p_business_id: b, p_customer_id: id, p_company_name: dto.companyName?.trim() || null,
      p_deal_title: dto.dealTitle?.trim() || null, p_deal_value: dto.dealValue ?? null, p_expected_close: dto.expectedClose ?? null,
    });
    if (error) throw dbError(error);
    return data;
  }

  // ── Companies ──
  async listCompanies(token: string, b: string, q: ListCompaniesDto) {
    const page = await this.companies(token, b).list({
      select: '*',
      eq: { industry: q.industry },
      search: { raw: q.search, columns: ['name', 'industry', 'city', 'website'] },
      order: { column: 'name', ascending: true },
      limit: q.limit, offset: q.offset,
    });
    const ids = (page.data as any[]).map((c) => c.id);
    if (!ids.length) return page;
    const db = this.supabase.forUser(token);
    const [contacts, deals] = await Promise.all([
      db.from('customers').select('company_id').eq('business_id', b).in('company_id', ids),
      db.from('deals').select('company_id, stage, value').eq('business_id', b).in('company_id', ids),
    ]);
    if (contacts.error) throw dbError(contacts.error);
    if (deals.error) throw dbError(deals.error);
    const stat = (id: string) => {
      const ds = (deals.data ?? []).filter((d: any) => d.company_id === id);
      const open = ds.filter((d: any) => d.stage !== 'won' && d.stage !== 'lost');
      return {
        contacts_count: (contacts.data ?? []).filter((c: any) => c.company_id === id).length,
        open_deals: open.length,
        open_value: Number(open.reduce((a: number, d: any) => a + Number(d.value), 0).toFixed(2)),
        won_value: Number(ds.filter((d: any) => d.stage === 'won').reduce((a: number, d: any) => a + Number(d.value), 0).toFixed(2)),
      };
    };
    return { ...page, data: (page.data as any[]).map((c) => ({ ...c, ...stat(c.id) })) };
  }

  async getCompany(token: string, b: string, id: string) {
    const company = await this.companies(token, b).get(id);
    const db = this.supabase.forUser(token);
    const [contacts, deals, activities] = await Promise.all([
      db.from('customers').select('id, name, phone, email, job_title, lifecycle_stage, lead_status, last_contacted_at')
        .eq('business_id', b).eq('company_id', id).order('name'),
      db.from('deals').select('id, title, value, currency_code, stage, probability, expected_close, won_at, invoice_id')
        .eq('business_id', b).eq('company_id', id).order('updated_at', { ascending: false }),
      db.from('activities').select('id, kind, title, body, due_at, done_at, customer_id')
        .eq('business_id', b).eq('company_id', id).order('created_at', { ascending: false }).limit(30),
    ]);
    for (const r of [contacts, deals, activities]) if (r.error) throw dbError(r.error);
    return { ...company, contacts: contacts.data, deals: deals.data, activities: activities.data };
  }

  createCompany(token: string, userId: string, b: string, dto: CompanyDto) {
    return this.companies(token, b).insert({ owner_user_id: userId, ...toColumns(dto, COMPANY_COLS) });
  }
  updateCompany(token: string, b: string, id: string, dto: UpdateCompanyDto) {
    return this.companies(token, b).update(id, toColumns(dto, COMPANY_COLS));
  }
  removeCompany(token: string, b: string, id: string) { return this.companies(token, b).remove(id); }

  listDeals(token: string, b: string, q: ListDealsDto) {
    return this.deals(token, b).list({
      select: DEAL_SELECT,
      eq: { stage: q.stage, customer_id: q.customerId, owner_user_id: q.ownerUserId, company_id: q.companyId },
      search: { raw: q.search, columns: ['title', 'source'] },
      refine: (x) => q.status === 'open' ? x.not('stage', 'in', '(won,lost)') : q.status === 'closed' ? x.in('stage', ['won', 'lost']) : x,
      order: { column: 'updated_at', ascending: false },
      limit: q.limit, offset: q.offset,
    });
  }

  getDeal(token: string, b: string, id: string) { return this.deals(token, b).get(id, DEAL_SELECT); }

  createDeal(token: string, userId: string, b: string, dto: CreateDealDto) {
    return this.deals(token, b).insert({ owner_user_id: userId, ...toColumns(dto, DEAL_COLS) }, DEAL_SELECT);
  }

  async updateDeal(token: string, b: string, id: string, dto: UpdateDealDto, userId: string | null = null) {
    const wasWon = dto.stage === 'won' ? (await this.deals(token, b).get(id, 'id, stage')).stage === 'won' : true;
    const deal = await this.deals(token, b).update(id, toColumns(dto, DEAL_COLS), DEAL_SELECT);
    if (!wasWon && deal.stage === 'won') {
      const automation = await this.afterWon(b, id, userId);
      return automation ? { ...deal, automation } : deal;
    }
    return deal;
  }

  async moveDeal(token: string, b: string, id: string, dto: MoveDealDto, userId: string | null = null) {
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
    if (dto.stage === 'won') {
      const automation = await this.afterWon(b, id, userId);
      if (automation) return { ...deal, automation };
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

  /** The business's VAT rate, as api_create_invoice falls back to it (14 when unset). */
  private async defaultVatRate(token: string, b: string): Promise<number> {
    const { data } = await this.supabase.forUser(token).from('businesses').select('default_vat_rate').eq('id', b).maybeSingle();
    const r = Number((data as { default_vat_rate?: number | null } | null)?.default_vat_rate);
    return Number.isFinite(r) && (data as any)?.default_vat_rate != null ? r : 14;
  }

  /** Bill a won deal for exactly its value: the deal price is final, VAT included (see vat-inclusive.ts). */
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
      items: vatInclusiveLines(deal.title, Number(deal.value), await this.defaultVatRate(token, b)),
    } as any);
    await this.deals(token, b).update(id, { invoice_id: invoice.id });
    return { deal: { ...deal, invoice_id: invoice.id }, invoice };
  }

  /** Deal → project in one transaction (crm_deal_to_project): idempotent, refuses lost deals. */
  async dealToProject(token: string, b: string, id: string, dto: DealProjectDto) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db.rpc('crm_deal_to_project', {
      p_business_id: b, p_deal_id: id, p_name: dto.name ?? null, p_board_template: dto.boardTemplate ?? 'client',
      p_start: dto.startDate ?? null, p_due: dto.dueDate ?? null,
    });
    if (error) throw dbError(error);
    const r = data as { projectId: string; created: boolean };
    const { data: project, error: pErr } = await db.from('projects').select('*').eq('business_id', b).eq('id', r.projectId).single();
    if (pErr) throw dbError(pErr);
    return { created: r.created, project };
  }

  listActivities(token: string, userId: string, b: string, q: ListActivitiesDto) {
    const { start, end } = cairoDayBounds(businessToday());
    const state = q.state ?? 'open';
    return this.activities(token, b).list({
      select: ACTIVITY_SELECT,
      eq: { customer_id: q.customerId, deal_id: q.dealId, company_id: q.companyId, kind: q.kind, assignee_user_id: q.assignee === 'me' ? userId : undefined },
      search: { raw: q.search, columns: ['title', 'body'] },
      refine: (x) => state === 'done' ? x.not('done_at', 'is', null)
        : state === 'open' ? x.is('done_at', null)
        : state === 'overdue' ? x.is('done_at', null).lt('due_at', start)
        : state === 'today' ? x.is('done_at', null).gte('due_at', start).lt('due_at', end)
        : state === 'upcoming' ? x.is('done_at', null).gte('due_at', end)
        : x,
      order: state === 'done' || state === 'all'
        ? { column: 'created_at', ascending: false }
        : { column: 'due_at', ascending: true, nullsFirst: false },
      limit: q.limit, offset: q.offset,
    });
  }

  createActivity(token: string, userId: string, b: string, dto: CreateActivityDto) {
    const row: Record<string, unknown> = { assignee_user_id: userId, ...toColumns(dto, ACTIVITY_COLS) };
    if (dto.logged) row.done_at = new Date().toISOString();
    return this.activities(token, b).insert(row, ACTIVITY_SELECT);
  }

  updateActivity(token: string, b: string, id: string, dto: UpdateActivityDto) {
    const patch = toColumns(dto, ACTIVITY_COLS);
    if (dto.done !== undefined) patch.done_at = dto.done ? new Date().toISOString() : null;
    return this.activities(token, b).update(id, patch, ACTIVITY_SELECT);
  }

  removeActivity(token: string, b: string, id: string) { return this.activities(token, b).remove(id); }
}

import { Injectable, Logger } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseService } from '../../supabase/supabase.service';
import { AuditService } from '../../common/audit/audit.service';
import { reportError } from '../../config/error-reporter';
import { addDays, businessToday } from '../../common/time/business-date';
import { NotificationsService } from '../notifications/notifications.service';
import { TaskTemplatesService } from '../work/task-templates.service';
import { SmartAssignService } from '../work/smart-assign.service';
import type { TaskTemplate } from '../work/task-templates.service';

/** business_events kinds this chain writes: its audit trail, its "already done" marker and the owner's history feed. */
export const EVENT = {
  leadQualified: 'automation.lead_qualified',
  /** Legacy single marker (before per-trigger markers); still honoured as "deal_won done". */
  onboarding: 'automation.onboarding',
} as const;
export type OnboardingTrigger = 'deal_won' | 'invoice_paid';
/** One marker per trigger, so a manual win does not block the invoice_paid checklist later. */
export const onboardingMarker = (t: OnboardingTrigger) => `${EVENT.onboarding}:${t}`;
/** Sources with no signed-in user (HMAC-verified webhook, cron sweep): the only ones allowed to act as the service role. */
const SERVICE_SOURCES = new Set<ChainSource>(['paymob', 'sweep']);
const MANAGER_ROLES = ['owner', 'admin'];

const OPEN_STAGES = ['new', 'qualified', 'proposal', 'negotiation'] as const;
const STAGE_RANK: Record<string, number> = { new: 0, qualified: 1, proposal: 2, negotiation: 3, won: 4, lost: 4 };
/** Sweep look-back: long enough to cover a missed cron run, short enough never to resurrect old deals. */
const SWEEP_HOURS = 48;

export type ChainSource = 'deal_won' | 'invoice_paid' | 'paymob' | 'manual' | 'ai' | 'sweep';
export interface LeadQualification {
  fit: 'fit' | 'not_fit' | 'unknown' | string;
  fitScore?: number | null;
  /** AI sales stage: new | qualifying | qualified | ready_to_buy | not_fit */
  stage?: string | null;
  /** Recommended offer / plan name, used in the deal title. */
  offer?: string | null;
  value?: number | null;
  actorUserId?: string | null;
}
export interface ChainOptions { source: ChainSource; actorUserId?: string | null }

/**
 * The deal stage a qualification earns (SPEC §5 stage alignment): fit = qualified,
 * an offer recommended = proposal, ready to buy = negotiation. Only ever moves a deal forward.
 */
export function stageFor(q: LeadQualification): 'qualified' | 'proposal' | 'negotiation' {
  if (q.stage === 'ready_to_buy') return 'negotiation';
  return q.offer?.trim() ? 'proposal' : 'qualified';
}

export type RunResult =
  | { projectId: string; projectCreated: boolean; tasksCreated: number; fallbacks: number }
  | { skipped: 'no_templates' | 'already_done' };
/** Combine the deal_won and invoice_paid runs of one payment into one answer. */
export function merge(a: RunResult, b: RunResult) {
  const ran = [a, b].filter((r): r is Extract<RunResult, { projectId: string }> => 'projectId' in r);
  if (!ran.length) {
    const done = [a, b].some((r) => 'skipped' in r && r.skipped === 'already_done');
    return { skipped: done ? 'already_done' as const : 'no_templates' as const };
  }
  return {
    projectId: ran[0].projectId,
    projectCreated: ran.some((r) => r.projectCreated),
    tasksCreated: ran.reduce((n, r) => n + r.tasksCreated, 0),
    fallbacks: ran.reduce((n, r) => n + r.fallbacks, 0),
  };
}

const YES = new Set(['true', 'yes', 'y', '1', 'نعم', 'اه', 'أيوه', 'ايوه']);
/**
 * Does a conditional checklist item apply? True when the lead's qualification
 * answer for that key is a yes, or the deal / invoice text mentions its keyword
 * ('wants_social_setup' → "social"). Unknown → skip (never create work nobody bought).
 */
export function conditionHolds(condition: string | null | undefined, ctx: { answers?: Record<string, unknown> | null; text?: string }): boolean {
  if (!condition) return true;
  const a = ctx.answers?.[condition];
  if (a === true || (typeof a === 'string' && YES.has(a.trim().toLowerCase()))) return true;
  const keyword = condition.replace(/^wants_/, '').replace(/_(setup|service|addon)$/, '').replace(/_/g, ' ').trim();
  return !!keyword && keyword.length >= 3 && (ctx.text ?? '').toLowerCase().includes(keyword);
}

/**
 * Step 4 of the journey: the business runs itself after a sale.
 *
 *   lead qualified as fit → open (or move) a deal, owner + deal owner notified
 *   deal won / invoice paid → project from the deal → onboarding tasks from the
 *     business's task templates → each task smart-assigned (role, workload, leave)
 *     → assignees notified (tasks_notify trigger) → owner notified with a summary
 *
 * Writes as the service role, but acts on its own only for the service sources
 * (Paymob webhook, cron sweep) or an owner/admin actor; for anyone else the owner
 * is asked instead (K1). EVERY query carries an explicit business_id filter. Idempotent by construction:
 *   - project: one per deal (looked up by deal_id; created with import_ref
 *     'deal:<id>' so a concurrent run hits the unique index, never a twin);
 *   - tasks: import_ref 'onb:<deal>:<template>:<n>' (unique per business);
 *   - a business_events marker per deal AND trigger (automation.onboarding:deal_won /
 *     :invoice_paid) stops later runs of that checklist (a project the owner deleted
 *     is not resurrected) without blocking the other trigger;
 *   - notifications only when this run actually created something.
 * Opt-in per business, checked before anything is written (no stage flip either):
 * nothing happens until the business has an active deal_won / invoice_paid template.
 * invoice_paid checklists run only from invoicePaid(), after status='paid' is verified.
 */
@Injectable()
export class AutomationService {
  private readonly logger = new Logger(AutomationService.name);
  /** In-process de-dupe of concurrent runs for the same key (webhook retry racing the sweep). */
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(
    private readonly supabase: SupabaseService,
    private readonly notifications: NotificationsService,
    private readonly templates: TaskTemplatesService,
    private readonly assign: SmartAssignService,
    private readonly audit: AuditService,
  ) {}

  private get db(): SupabaseClient { return this.supabase.admin(); }

  private once<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const running = this.inflight.get(key) as Promise<T> | undefined;
    if (running) return running;
    const p = fn().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async hasMarker(businessId: string, entityType: string, entityId: string, kind: string): Promise<boolean> {
    const { data, error } = await this.db.from('business_events').select('id')
      .eq('business_id', businessId).eq('entity_type', entityType).eq('entity_id', entityId).eq('kind', kind).limit(1);
    if (error) throw error;
    return !!data?.length;
  }

  private async mark(businessId: string, entityType: string, entityId: string, kind: string, actor: string | null, data: Record<string, unknown>) {
    const { error } = await this.db.from('business_events')
      .insert({ business_id: businessId, entity_type: entityType, entity_id: entityId, kind, actor_user_id: actor, data });
    if (error) this.logger.warn(`automation marker ${kind} not written: ${error.code ?? error.message}`);
  }

  private async ownerOf(businessId: string): Promise<{ ownerId: string | null; businessType: string | null }> {
    const { data } = await this.db.from('businesses').select('owner_id, business_type').eq('id', businessId).maybeSingle();
    return { ownerId: (data as any)?.owner_id ?? null, businessType: (data as any)?.business_type ?? null };
  }

  private notify(userId: string | null, businessId: string, n: { titleEn: string; titleAr: string; bodyEn: string; bodyAr: string }, data: Record<string, string>) {
    if (!userId) return Promise.resolve();
    return this.notifications.sendToUser(userId, n, { type: 'general', ...data }, businessId)
      .catch((e) => reportError('automation.notify', e));
  }

  // ── 1. Lead qualified as fit → deal ─────────────────────────────────────────

  onLeadQualified(businessId: string, customerId: string, q: LeadQualification) {
    return this.once(`lead:${businessId}:${customerId}`, () => this.leadQualified(businessId, customerId, q));
  }

  private async leadQualified(businessId: string, customerId: string, q: LeadQualification) {
    if (q.fit !== 'fit') return { skipped: 'not_fit' as const };
    const { data: customer, error: cErr } = await this.db.from('customers').select('id, name, lifecycle_stage, company_id')
      .eq('business_id', businessId).eq('id', customerId).maybeSingle();
    if (cErr) throw cErr;
    if (!customer) return { skipped: 'customer_not_found' as const };
    const target = stageFor(q);

    const { data: open, error: dErr } = await this.db.from('deals').select('id, title, stage, owner_user_id')
      .eq('business_id', businessId).eq('customer_id', customerId).in('stage', OPEN_STAGES as unknown as string[])
      .order('created_at', { ascending: false }).limit(1);
    if (dErr) throw dErr;

    let deal: any = open?.[0] ?? null;
    if (!deal) {
      // Just closed (won or lost) in the last 30 days → don't open a second deal from a stale qualification.
      const { data: closed } = await this.db.from('deals').select('id').eq('business_id', businessId).eq('customer_id', customerId)
        .in('stage', ['won', 'lost']).gte('updated_at', new Date(Date.now() - 30 * 86_400_000).toISOString()).limit(1);
      if (closed?.length) return { skipped: 'recently_closed' as const, dealId: closed[0].id };
    }
    const { ownerId } = await this.ownerOf(businessId);
    let action: 'created' | 'moved' | 'unchanged' = 'unchanged';
    if (!deal) {
      const seller = await this.assign.suggest(this.db, businessId, 'sales');
      const title = `${customer.name || 'New lead'} — ${q.offer?.trim() || 'New deal'}`.slice(0, 200);
      const { data: created, error } = await this.db.from('deals').insert({
        business_id: businessId, customer_id: customerId, company_id: customer.company_id ?? null, title, stage: target,
        value: q.value && q.value > 0 ? q.value : 0, source: 'ai_sales', owner_user_id: seller.pick ?? ownerId,
      }).select('id, title, stage, owner_user_id').single();
      if (!error) {
        deal = created; action = 'created';
      } else if (error.code === '23505') {
        // Another instance opened it first (unique deals_ai_sales_open_uq): load theirs, then move it forward below.
        const { data: theirs, error: tErr } = await this.db.from('deals').select('id, title, stage, owner_user_id')
          .eq('business_id', businessId).eq('customer_id', customerId).in('stage', OPEN_STAGES as unknown as string[])
          .order('created_at', { ascending: false }).limit(1);
        if (tErr) throw tErr;
        if (!theirs?.length) throw error;
        deal = theirs[0];
      } else {
        throw error;
      }
    }
    if (action !== 'created' && STAGE_RANK[deal.stage] < STAGE_RANK[target]) {
      const { data: moved, error } = await this.db.from('deals').update({ stage: target })
        .eq('business_id', businessId).eq('id', deal.id).select('id, title, stage, owner_user_id').single();
      if (error) throw error;
      deal = moved; action = 'moved';
    }
    if (customer.lifecycle_stage === 'lead') {
      await this.db.from('customers').update({ lifecycle_stage: 'prospect' }).eq('business_id', businessId).eq('id', customerId).eq('lifecycle_stage', 'lead');
    }
    if (action === 'unchanged') return { action, dealId: deal.id, stage: deal.stage };

    await this.mark(businessId, 'customers', customerId, EVENT.leadQualified, q.actorUserId ?? null,
      { dealId: deal.id, action, stage: deal.stage, fitScore: q.fitScore ?? null, offer: q.offer ?? null });
    this.audit.record({ businessId, userId: q.actorUserId ?? null, action: 'automation.lead_qualified', entity: 'deals', entityId: deal.id,
      details: { customerId, action, stage: deal.stage, fitScore: q.fitScore ?? null } });
    if (action === 'created') {
      // Link the qualification row to its deal (best effort; table ships in A4's migration).
      await this.db.from('lead_qualifications').update({ deal_id: deal.id })
        .eq('business_id', businessId).eq('customer_id', customerId).is('deal_id', null)
        .then(({ error: lqErr }) => { if (lqErr && !/does not exist|schema cache/i.test(lqErr.message ?? '')) this.logger.warn(`lead_qualifications link: ${lqErr.code}`); });
    }
    const who = customer.name || 'A lead';
    const ready = target === 'negotiation';
    const msg = {
      titleEn: ready ? `${who} is ready to buy` : `New qualified lead: ${who}`,
      titleAr: ready ? `${who} جاهز للشراء` : `عميل محتمل مؤهل: ${who}`,
      bodyEn: `${action === 'created' ? 'A deal was opened' : 'The deal moved'} to ${deal.stage}${q.fitScore != null ? ` (fit score ${q.fitScore})` : ''}.`,
      bodyAr: `${action === 'created' ? 'تم فتح صفقة' : 'تم نقل الصفقة'} إلى مرحلة ${deal.stage}${q.fitScore != null ? ` (درجة الملاءمة ${q.fitScore})` : ''}.`,
    };
    const data = { event: ready ? 'lead_ready_to_buy' : 'lead_qualified', route: 'crm', entity_id: deal.id, customer_id: customerId };
    await this.notify(ownerId, businessId, msg, data);
    if (deal.owner_user_id && deal.owner_user_id !== ownerId) await this.notify(deal.owner_user_id, businessId, msg, data);
    return { action, dealId: deal.id, stage: deal.stage };
  }

  // ── Who may start onboarding (K1) ───────────────────────────────────────────

  private async isManager(businessId: string, userId: string | null | undefined): Promise<boolean> {
    if (!userId) return false;
    const { data } = await this.db.from('business_members').select('role').eq('business_id', businessId).eq('user_id', userId).maybeSingle();
    return MANAGER_ROLES.includes(String((data as any)?.role ?? ''));
  }

  /**
   * The chain writes as the service role, so it acts on its own only for the
   * service sources (Paymob webhook, sweep) or for an owner/admin. A sales rep or
   * accountant who wins a deal / records a payment must not create projects and
   * hand out work that RLS would refuse them: the owner is asked instead.
   */
  private async mayAct(businessId: string, opts: ChainOptions): Promise<boolean> {
    return SERVICE_SOURCES.has(opts.source) || this.isManager(businessId, opts.actorUserId);
  }

  private async askOwner(businessId: string, deal: { id: string; title: string }, opts: ChainOptions, why: 'won' | 'paid') {
    const { ownerId } = await this.ownerOf(businessId);
    const names = opts.actorUserId ? await this.names(businessId, [opts.actorUserId]) : new Map<string, string>();
    const name = opts.actorUserId ? names.get(opts.actorUserId) : undefined;
    await this.notify(ownerId, businessId, {
      titleEn: `${why === 'won' ? 'Deal won' : 'Invoice paid'}: ${deal.title} — start onboarding?`.slice(0, 120),
      titleAr: `${why === 'won' ? 'صفقة مكسوبة' : 'فاتورة مدفوعة'}: ${deal.title} — نبدأ التنفيذ؟`.slice(0, 120),
      bodyEn: `${name || 'A team member'} ${why === 'won' ? 'marked it won' : 'recorded the payment'}. Open it to start the project and onboarding tasks.`,
      bodyAr: `${name || 'أحد أعضاء الفريق'} ${why === 'won' ? 'سجّلها كمكسوبة' : 'سجّل الدفعة'}. افتحها لبدء المشروع ومهام التنفيذ.`,
    }, { event: 'onboarding_needs_approval', action: 'start_onboarding', route: 'crm', entity_id: deal.id });
    return { skipped: 'needs_manager' as const, dealId: deal.id };
  }

  /** Businesses that opted in (an active deal_won / invoice_paid template). The sweep only ever looks at these (C1). */
  private async optedInBusinesses(): Promise<string[]> {
    const { data, error } = await this.db.from('task_templates').select('business_id')
      .eq('active', true).in('trigger', ['deal_won', 'invoice_paid']).limit(1000);
    if (error) return [];
    return [...new Set((data ?? []).map((r: any) => r.business_id as string))];
  }

  // ── 2. Invoice paid → deal won → deal_won + invoice_paid checklists ─────────

  onInvoicePaid(businessId: string, invoiceId: string, opts: ChainOptions) {
    return this.once(`inv:${businessId}:${invoiceId}`, () => this.invoicePaid(businessId, invoiceId, opts));
  }

  private async invoicePaid(businessId: string, invoiceId: string, opts: ChainOptions) {
    // Opt-in check at the VERY top (C1): a business without templates is not read further,
    // never written to and never notified — no stage flip, no customer change.
    const tpls = await this.templates.activeFor(this.db, businessId, ['deal_won', 'invoice_paid']);
    if (tpls === null) return { skipped: 'templates_unavailable' as const };
    if (!tpls.length) return { skipped: 'no_templates' as const };

    const { data: inv, error } = await this.db.from('invoices').select('id, status, customer_id, deal_id')
      .eq('business_id', businessId).eq('id', invoiceId).maybeSingle();
    if (error) throw error;
    if (!inv) return { skipped: 'invoice_not_found' as const };
    if (inv.status !== 'paid') return { skipped: 'not_paid' as const };
    // The deal is linked either way round: deals.invoice_id (POST /crm/deals/:id/invoice) or invoices.deal_id.
    let q = this.db.from('deals').select('id, title, stage').eq('business_id', businessId).neq('stage', 'lost');
    q = inv.deal_id ? q.or(`invoice_id.eq.${inv.id},id.eq.${inv.deal_id}`) : q.eq('invoice_id', inv.id);
    const { data: deals, error: dErr } = await q.order('created_at', { ascending: true }).limit(1);
    if (dErr) throw dErr;
    const deal = deals?.[0];
    if (!deal) return { skipped: 'no_deal' as const };
    if (!(await this.mayAct(businessId, opts))) return this.askOwner(businessId, deal, opts, 'paid');

    if (deal.stage !== 'won') {
      // Paid means won. The deals triggers stamp won_at and tell the managers.
      const { error: uErr } = await this.db.from('deals').update({ stage: 'won' }).eq('business_id', businessId).eq('id', deal.id);
      if (uErr) throw uErr;
      if (inv.customer_id) {
        await this.db.from('customers').update({ lifecycle_stage: 'customer' })
          .eq('business_id', businessId).eq('id', inv.customer_id).in('lifecycle_stage', ['lead', 'prospect']);
      }
    }
    const won = await this.loadWonDeal(businessId, deal.id);
    if ('skipped' in won) return won;
    const a = await this.runTrigger(businessId, won.deal, 'deal_won', tpls.filter((t) => t.trigger === 'deal_won'), opts);
    const b = await this.runTrigger(businessId, won.deal, 'invoice_paid', tpls.filter((t) => t.trigger === 'invoice_paid'), opts);
    return merge(a, b);
  }

  // ── 3. Deal won → project → onboarding tasks → smart assignment → notifications

  onDealWon(businessId: string, dealId: string, opts: ChainOptions) {
    return this.once(`deal:${businessId}:${dealId}`, () => this.dealWon(businessId, dealId, opts));
  }

  private async loadWonDeal(businessId: string, dealId: string): Promise<{ deal: any } | { skipped: 'deal_not_found' | 'not_won' }> {
    const { data: deal, error } = await this.db.from('deals')
      .select('id, title, stage, value, customer_id, owner_user_id, expected_close, invoice_id')
      .eq('business_id', businessId).eq('id', dealId).maybeSingle();
    if (error) throw error;
    if (!deal) return { skipped: 'deal_not_found' };
    if (deal.stage !== 'won') return { skipped: 'not_won' };
    return { deal };
  }

  /** A win runs only the deal_won checklists; invoice_paid ones wait for a verified payment (invoicePaid). */
  private async dealWon(businessId: string, dealId: string, opts: ChainOptions) {
    const tpls = await this.templates.activeFor(this.db, businessId, ['deal_won']);
    if (tpls === null) return { skipped: 'templates_unavailable' as const };
    if (!tpls.length) return { skipped: 'no_templates' as const };
    const won = await this.loadWonDeal(businessId, dealId);
    if ('skipped' in won) return won;
    if (!(await this.mayAct(businessId, opts))) return this.askOwner(businessId, won.deal, opts, 'won');
    return this.runTrigger(businessId, won.deal, 'deal_won', tpls, opts);
  }

  private async triggerDone(businessId: string, dealId: string, trigger: OnboardingTrigger): Promise<boolean> {
    if (await this.hasMarker(businessId, 'deals', dealId, onboardingMarker(trigger))) return true;
    return trigger === 'deal_won' && this.hasMarker(businessId, 'deals', dealId, EVENT.onboarding);
  }

  /** One checklist trigger for one deal, at most once (per-trigger marker + unique import_refs). */
  private runTrigger(businessId: string, deal: any, trigger: OnboardingTrigger, tpls: TaskTemplate[], opts: ChainOptions): Promise<RunResult> {
    if (!tpls.length) return Promise.resolve({ skipped: 'no_templates' as const });
    return this.once(`run:${businessId}:${deal.id}:${trigger}`, () => this.runTriggerInner(businessId, deal, trigger, tpls, opts));
  }

  private async runTriggerInner(businessId: string, deal: any, trigger: OnboardingTrigger, tpls: TaskTemplate[], opts: ChainOptions): Promise<RunResult> {
    const dealId = deal.id as string;
    if (await this.triggerDone(businessId, dealId, trigger)) return { skipped: 'already_done' as const };

    const { ownerId } = await this.ownerOf(businessId);
    const project = await this.ensureProject(businessId, deal, ownerId);
    const ctx = tpls.some((t) => t.items.some((x) => x.condition)) ? await this.conditionContext(businessId, deal) : {};
    // R4: tasks already in the project (e.g. made by the AI's start_onboarding) are not created twice.
    const have = new Set<string>();
    if (!project.created) {
      const { data: existing } = await this.db.from('tasks').select('title').eq('business_id', businessId).eq('project_id', project.id).limit(500);
      for (const t of (existing ?? []) as any[]) have.add(String(t.title ?? '').trim().toLowerCase());
    }

    // Onboarding tasks, each smart-assigned. extraLoad spreads one checklist across the team.
    const today = businessToday();
    const extraLoad = new Map<string, number>();
    const assigned: Array<{ title: string; userId: string | null; fallback: boolean; role: string | null }> = [];
    let created = 0;
    for (const t of tpls) {
      for (const [n, item] of t.items.entries()) {
        if (!conditionHolds(item.condition, ctx)) continue;
        if (have.has(item.title.trim().toLowerCase())) continue;
        const s = await this.assign.suggest(this.db, businessId, { role: item.role, jobTitle: item.job_title }, { extraLoad });
        if (s.pick) extraLoad.set(s.pick, (extraLoad.get(s.pick) ?? 0) + 1);
        const { error: tErr } = await this.db.from('tasks').insert({
          business_id: businessId, project_id: project.id, deal_id: dealId, customer_id: deal.customer_id ?? null,
          title: item.title, description: item.description ?? null, priority: item.priority ?? 'medium',
          due_date: addDays(today, item.due_days), estimate_minutes: item.estimate_minutes ?? null,
          assignee_user_id: s.pick, created_by: ownerId, tags: ['onboarding'],
          import_ref: `onb:${dealId}:${t.id}:${n}`,
        });
        if (tErr) {
          if (tErr.code === '23505') continue; // created by an earlier / concurrent run
          throw tErr;
        }
        created++;
        have.add(item.title.trim().toLowerCase());
        assigned.push({ title: item.title, userId: s.pick, fallback: s.fallback, role: item.job_title ?? item.role ?? null });
        if (s.pick) {
          await this.db.from('project_members').upsert(
            { business_id: businessId, project_id: project.id, user_id: s.pick, role: 'member' },
            { onConflict: 'project_id,user_id', ignoreDuplicates: true },
          );
        }
      }
    }

    const fallbacks = assigned.filter((a) => a.fallback).length;
    await this.mark(businessId, 'deals', dealId, onboardingMarker(trigger), opts.actorUserId ?? null, {
      trigger, projectId: project.id, projectCreated: project.created, tasksCreated: created, fallbacks,
      templates: tpls.map((t) => t.id), source: opts.source,
    });
    this.audit.record({ businessId, userId: opts.actorUserId ?? null, action: 'automation.onboarding', entity: 'projects', entityId: project.id,
      details: { dealId, trigger, source: opts.source, projectCreated: project.created, tasksCreated: created, fallbacks } });

    if (project.created || created > 0) {
      const people = new Map<string, number>();
      for (const a of assigned) if (a.userId) people.set(a.userId, (people.get(a.userId) ?? 0) + 1);
      const names = await this.names(businessId, [...people.keys()]);
      const list = [...people.entries()].map(([id, c]) => `${names.get(id) || 'Owner'} (${c})`).join(', ');
      const paid = trigger === 'invoice_paid';
      await this.notify(ownerId, businessId, {
        titleEn: `${paid ? 'Paid — next steps' : 'Onboarding started'}: ${deal.title}`.slice(0, 120),
        titleAr: `${paid ? 'تم الدفع — الخطوات التالية' : 'بدأ تنفيذ'}: ${deal.title}`.slice(0, 120),
        bodyEn: `${project.created ? 'Project ready' : 'Project updated'} with ${created} task(s)${list ? `, assigned to ${list}` : ''}.${fallbacks ? ` ${fallbacks} need a team member with the right role.` : ''}`,
        bodyAr: `${project.created ? 'المشروع جاهز' : 'تم تحديث المشروع'} بعدد ${created} مهمة${list ? `، موزعة على ${list}` : ''}.${fallbacks ? ` ${fallbacks} مهمة تحتاج موظفًا بالدور المناسب.` : ''}`,
      }, { event: 'project_created', route: 'projects', entity_id: project.id, deal_id: dealId, trigger });
      // Assignees' "new task" rows were written by the tasks trigger; deliver them now.
      await this.notifications.pushPending(200).catch((e) => reportError('automation.pushPending', e));
    }
    return { projectId: project.id, projectCreated: project.created, tasksCreated: created, fallbacks };
  }

  /** One project per deal (the same fields crm_deal_to_project sets), race-safe through import_ref. */
  private async ensureProject(businessId: string, deal: any, ownerId: string | null): Promise<{ id: string; created: boolean }> {
    const find = async () => {
      const { data, error } = await this.db.from('projects').select('id').eq('business_id', businessId).eq('deal_id', deal.id)
        .order('created_at', { ascending: true }).limit(1);
      if (error) throw error;
      return data?.[0]?.id as string | undefined;
    };
    const existing = await find();
    if (existing) return { id: existing, created: false };
    const start = businessToday();
    const due = deal.expected_close && deal.expected_close >= start ? deal.expected_close : null;
    let company: string | null = null;
    if (deal.customer_id) {
      const { data: c } = await this.db.from('customers').select('company_id').eq('business_id', businessId).eq('id', deal.customer_id).maybeSingle();
      company = (c as any)?.company_id ?? null;
    }
    const lead = deal.owner_user_id ?? ownerId;
    const { data, error } = await this.db.from('projects').insert({
      business_id: businessId, customer_id: deal.customer_id ?? null, company_id: company, deal_id: deal.id,
      name: String(deal.title).slice(0, 200), description: `Started automatically from the deal “${deal.title}”.`.slice(0, 4000),
      owner_user_id: lead, status: 'active', board_template: 'client', start_date: start, due_date: due,
      budget: Number(deal.value) > 0 ? Number(deal.value) : null, import_ref: `deal:${deal.id}`,
    }).select('id').single();
    if (error) {
      if (error.code === '23505') {
        const again = await find();
        if (again) return { id: again, created: false };
      }
      throw error;
    }
    if (lead) {
      await this.db.from('project_members').upsert(
        { business_id: businessId, project_id: data.id, user_id: lead, role: 'lead' },
        { onConflict: 'project_id,user_id', ignoreDuplicates: true },
      );
    }
    await this.db.from('activities').insert({
      business_id: businessId, customer_id: deal.customer_id ?? null, deal_id: deal.id, kind: 'note',
      title: `Project started: ${deal.title}`.slice(0, 200), done_at: new Date().toISOString(),
    });
    return { id: data.id, created: true };
  }

  /** What the customer bought / said, for conditional checklist items. */
  private async conditionContext(businessId: string, deal: any): Promise<{ answers: Record<string, unknown> | null; text: string }> {
    const parts: string[] = [String(deal.title ?? '')];
    let answers: Record<string, unknown> | null = null;
    if (deal.customer_id) {
      const { data } = await this.db.from('lead_qualifications').select('answers')
        .eq('business_id', businessId).eq('customer_id', deal.customer_id).maybeSingle();
      answers = ((data as any)?.answers && typeof (data as any).answers === 'object') ? (data as any).answers : null;
    }
    const { data: invs } = await this.db.from('invoices').select('id').eq('business_id', businessId)
      .or(deal.invoice_id ? `id.eq.${deal.invoice_id},deal_id.eq.${deal.id}` : `deal_id.eq.${deal.id}`).limit(5);
    const ids = (invs ?? []).map((i: any) => i.id);
    if (ids.length) {
      const { data: lines } = await this.db.from('invoice_items').select('description').in('invoice_id', ids).limit(100);
      for (const l of (lines ?? []) as any[]) parts.push(String(l.description ?? ''));
    }
    return { answers, text: parts.join(' \n ') };
  }

  private async names(businessId: string, ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const { data } = await this.db.from('business_members').select('user_id, display_name').eq('business_id', businessId).in('user_id', ids);
    return new Map((data ?? []).map((m: any) => [m.user_id, (m.display_name ?? '').trim()]));
  }

  // ── Backstop sweep (jobs/run-events) ────────────────────────────────────────

  /** Who moved the deal to won (deals_event trigger stamps actor_user_id = auth.uid(); null = system / service role). */
  private async wonBySystemOrManager(businessId: string, dealId: string): Promise<boolean> {
    const { data } = await this.db.from('business_events').select('actor_user_id, data')
      .eq('business_id', businessId).eq('entity_type', 'deals').eq('entity_id', dealId).in('kind', ['stage_changed', 'created'])
      .order('created_at', { ascending: false }).limit(10);
    const ev = (data ?? []).find((e: any) => e?.data?.to === 'won');
    if (!ev?.actor_user_id) return true;
    return this.isManager(businessId, ev.actor_user_id);
  }

  /**
   * Catches anything a hook missed (webhook retry, a deal won in the database,
   * a qualification written by another service): recently won deals, recently
   * paid invoices linked to a deal, and recent fit qualifications. Every handler
   * is idempotent, so re-processing the same rows is a no-op.
   */
  async sweep() {
    const since = new Date(Date.now() - SWEEP_HOURS * 3600_000).toISOString();
    const out = { optedIn: 0, dealsWon: 0, invoicesPaid: 0, leadsQualified: 0, errors: 0 };
    const run = async (fn: () => Promise<any>, bump: keyof typeof out) => {
      try {
        const r = await fn();
        if (r && !r.skipped && (r.projectCreated || r.tasksCreated || r.action === 'created' || r.action === 'moved')) out[bump]++;
      } catch (e) { out.errors++; reportError(`automation.sweep.${bump}`, e); }
    };

    // Only opted-in businesses (C1): every other tenant's deals and payments are never even read.
    const optedIn = await this.optedInBusinesses();
    out.optedIn = optedIn.length;
    const { data: won, error: wErr } = optedIn.length
      ? await this.db.from('deals').select('id, business_id').in('business_id', optedIn).eq('stage', 'won').gte('won_at', since).limit(200)
      : { data: [], error: null };
    if (wErr) reportError('automation.sweep.deals', wErr);
    for (const d of (won ?? []) as any[]) {
      // Won by a non-manager → the hook already asked the owner; the sweep must not override that (K1).
      if (!(await this.wonBySystemOrManager(d.business_id, d.id))) continue;
      await run(() => this.onDealWon(d.business_id, d.id, { source: 'sweep' }), 'dealsWon');
    }

    // Paid invoices: every settlement (manual record or Paymob) writes a payments row.
    const { data: pays, error: pErr } = optedIn.length
      ? await this.db.from('payments').select('business_id, invoice_id, created_by').in('business_id', optedIn)
        .not('invoice_id', 'is', null).gte('created_at', since).order('created_at', { ascending: false }).limit(500)
      : { data: [], error: null };
    if (pErr) reportError('automation.sweep.invoices', pErr);
    const seen = new Set<string>();
    for (const p of (pays ?? []) as any[]) {
      const key = `${p.business_id}:${p.invoice_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Recorded by an accountant / sales rep → the owner was asked; Paymob rows have no created_by.
      if (p.created_by && !(await this.isManager(p.business_id, p.created_by))) continue;
      await run(() => this.onInvoicePaid(p.business_id, p.invoice_id, { source: 'sweep' }), 'invoicesPaid');
    }

    const { data: quals, error: qErr } = await this.db.from('lead_qualifications')
      .select('business_id, customer_id, fit, fit_score, stage, recommended_offer, updated_at').eq('fit', 'fit').gte('updated_at', since).limit(200);
    if (qErr && !/does not exist|schema cache/i.test(qErr.message ?? '')) reportError('automation.sweep.leads', qErr);
    for (const q of (quals ?? []) as any[]) {
      if (await this.hasMarker(q.business_id, 'customers', q.customer_id, EVENT.leadQualified).catch(() => true)) continue;
      await run(() => this.onLeadQualified(q.business_id, q.customer_id, { fit: q.fit, fitScore: q.fit_score, stage: q.stage, offer: q.recommended_offer ?? null }), 'leadsQualified');
    }
    return out;
  }
}

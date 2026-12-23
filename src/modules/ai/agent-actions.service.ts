import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { SupabaseService } from '../../supabase/supabase.service';
import { AuditService } from '../../common/audit/audit.service';
import { MetaConnectService } from '../social/meta-connect.service';
import { InvoicesService } from '../invoices/invoices.service';
import { PaymentsService } from '../payments/payments.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ProductsService } from '../products/products.service';
import { UNITS } from '../products/products.constants';
import { TeamService } from '../team/team.service';
import { EVENT, onboardingMarker, type OnboardingTrigger } from '../lifecycle/automation.service';
import { SmartAssignService } from '../work/smart-assign.service';
import { vatInclusiveLines } from '../crm/vat-inclusive';
import { loadEnv } from '../../config/env';
import {
  AGENT_ACTION_POLICY, BUSINESS_AGENT_ACTIONS, DEFAULT_ONBOARDING, DEAL_STAGE_FOR, autonomyFor, autonomyLevel, cleanAnswers, idemKey,
  isBusinessAction, offersFor, pickAssignee, pricesIn, qualify, templateItems, approvedDiscount, handoffScenario, isRaqimoSeller, trialLink, PLAN_IDS,
  type HandoffScenario,
  type Autonomy, type BusinessAction, type TemplateItem, type WorkloadMember,
} from './agent-actions.business';
import { CustomersService } from '../customers/customers.service';
import { CrmService } from '../crm/crm.service';
import { WorkService } from '../work/work.service';
import { HrService } from '../hr/hr.service';
import { SocialService } from '../social/social.service';
import { CommerceService } from '../commerce/commerce.service';
import { RecurringInvoicesService } from '../invoices/recurring-invoices.service';
import { ExpenseBudgetsService } from '../payments/expense-budgets.service';
import { ProposalsService } from '../proposals/proposals.service';
import { resolveTaskPerson } from './proposals/task-person';
import { addDays, businessToday } from '../../common/time/business-date';

/** Agent actions beyond money (CRM, follow-ups, tasks, HR, chats). Prepared as proposals; executed only on confirm. */
export const AGENT_ACTIONS = [
  'create_lead', 'update_lead_status', 'qualify_lead', 'create_deal', 'move_deal', 'schedule_follow_up',
  'log_activity', 'complete_follow_up', 'create_task', 'update_task_status', 'add_task_comment', 'decide_leave', 'reply_to_chat', 'assign_conversation',
  'start_project_from_deal', 'create_recurring_invoice', 'set_recurring_invoice_status', 'set_customer_reminders', 'set_budget',
  'adjust_stock', 'create_proposal',
  ...BUSINESS_AGENT_ACTIONS,
] as const;
export type AgentAction = (typeof AGENT_ACTIONS)[number];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAGE_LABEL: Record<string, [string, string]> = {
  new: ['New', 'جديدة'], qualified: ['Qualified', 'مؤهلة'], proposal: ['Proposal sent', 'عرض سعر'],
  negotiation: ['Negotiation', 'تفاوض'], won: ['Won', 'تم الفوز'], lost: ['Lost', 'خسارة'],
};
const ENUMS: Record<string, readonly string[]> = {
  status: ['new', 'contacted', 'qualified', 'unqualified'],
  stage: ['new', 'qualified', 'proposal', 'negotiation', 'won', 'lost'],
  followKind: ['follow_up', 'call', 'meeting', 'whatsapp', 'email'],
  logKind: ['call', 'meeting', 'whatsapp', 'email', 'note'],
  priority: ['none', 'low', 'medium', 'high', 'urgent'],
  taskStatus: ['backlog', 'todo', 'in_progress', 'review', 'blocked', 'done', 'cancelled'],
  decision: ['approved', 'rejected'],
  source: ['instagram', 'facebook', 'whatsapp', 'tiktok', 'website', 'referral', 'walk_in', 'phone', 'event', 'other'],
  frequency: ['weekly', 'monthly', 'quarterly', 'yearly'],
  recurringStatus: ['active', 'paused'],
};
const FREQ_LABEL: Record<string, [string, string]> = {
  weekly: ['every week', 'كل أسبوع'], monthly: ['every month', 'كل شهر'], quarterly: ['every quarter', 'كل ربع سنة'], yearly: ['every year', 'كل سنة'],
};
/** The budget for this category (case-insensitive), or the all-spending budget when category is null. */
function sameBudget<T extends { category: string | null }>(rows: T[], cat: string | null): T | undefined {
  return rows.find((x) => (x.category === null ? cat === null : cat !== null && x.category.trim().toLowerCase() === cat.toLowerCase()));
}
/** Model line items → checked invoice lines (description, quantity > 0, price ≥ 0), or null if any is bad. */
function lines(v: unknown) {
  if (!Array.isArray(v) || !v.length || v.length > 50) return null;
  const out = v.map((i: any) => ({ description: str(i?.description, 300), quantity: num(i?.quantity) ?? 1, unitPrice: num(i?.unit_price) }));
  return out.every((i) => i.description && Number.isFinite(i.quantity) && i.quantity > 0 && Number.isFinite(i.unitPrice) && (i.unitPrice as number) >= 0)
    ? (out as { description: string; quantity: number; unitPrice: number }[]) : null;
}
/** The model's arguments never reach a service unchecked: enums are closed lists. */
function pick(v: unknown, list: readonly string[], fallback?: string): string | undefined {
  return typeof v === 'string' && list.includes(v) ? v : fallback;
}
const str = (v: unknown, max = 500) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const id = (v: unknown) => (typeof v === 'string' && UUID_RE.test(v) ? v : null);
function need<T>(v: T | null | undefined, what: string): T {
  if (v === undefined || v === null || v === '') throw new BadRequestException(`Missing or invalid ${what}.`);
  return v;
}
function when(v: unknown): string {
  const t = Date.parse(String(v ?? ''));
  if (Number.isNaN(t)) throw new BadRequestException('Missing or invalid date.');
  return new Date(t).toISOString();
}
/** A calendar date (YYYY-MM-DD) or null; anything else is dropped, never stored as model text. */
const date = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);
const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : undefined);

/** Marks the draft invoices the AI made for a ready lead (so a repeat "send me the link" reuses one). */
const AI_SALES_NOTE = '[ai_sales]';

@Injectable()
export class AgentActionsService {
  private static readonly log = new Logger('AgentActionsService');
  constructor(
    private readonly supabase: SupabaseService,
    private readonly customers: CustomersService,
    private readonly crm: CrmService,
    private readonly work: WorkService,
    private readonly hr: HrService,
    private readonly social: SocialService,
    private readonly commerce: CommerceService,
    private readonly recurring: RecurringInvoicesService,
    private readonly budgets: ExpenseBudgetsService,
    private readonly proposals: ProposalsService,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly meta?: MetaConnectService,
    @Optional() private readonly invoices?: InvoicesService,
    @Optional() private readonly payments?: PaymentsService,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  isAgentAction(tool: string): tool is AgentAction { return (AGENT_ACTIONS as readonly string[]).includes(tool); }

  /** The business-agent tools this role may use (AiService.allowedActions adds them; execute re-checks). */
  static agentActionsForRole(role: string | null | undefined): BusinessAction[] {
    return BUSINESS_AGENT_ACTIONS.filter((t) => AGENT_ACTION_POLICY[t].roles.includes(role ?? ''));
  }

  /** Server-side autonomy decision (the agent's advisory `autonomy` is never trusted). */
  static autonomyFor(tool: string, level: unknown, args: Record<string, unknown> = {}, playbook?: unknown): Autonomy {
    return autonomyFor(tool, level, args, playbook);
  }

  /** Looks the referenced records up through RLS so the summary names real things and foreign ids fail early. */
  async prepare(token: string, b: string, tool: AgentAction, raw: Record<string, unknown>, ar: boolean) {
    const t = (en: string, a: string) => (ar ? a : en);
    const db = this.supabase.forUser(token);
    const problems: string[] = [];
    const one = async (table: string, id: unknown, cols: string, label: [string, string]) => {
      if (typeof id !== 'string' || !UUID_RE.test(id)) { problems.push(t(`${label[0]} was not identified.`, `لم يتم تحديد ${label[1]}.`)); return null; }
      const { data } = await db.from(table).select(cols).eq('business_id', b).eq('id', id).maybeSingle();
      if (!data) problems.push(t(`${label[0]} was not found.`, `لم يتم العثور على ${label[1]}.`));
      return data as any;
    };
    const args: Record<string, unknown> = { ...raw };
    if (isBusinessAction(tool)) return this.prepareBusiness(token, b, tool, raw, ar);
    switch (tool) {
      case 'create_lead': {
        const name = str(raw.name, 160);
        if (!name) problems.push(t('The lead needs a name.', 'العميل المحتمل يحتاج اسمًا.'));
        if (!str(raw.phone) && !str(raw.email)) problems.push(t('Add a phone or email to reach them.', 'أضف هاتفًا أو بريدًا للتواصل.'));
        return { arguments: args, problems, summary: t(`New lead: ${name ?? '?'}${raw.company ? ` (${raw.company})` : ''}${raw.source ? ` · from ${raw.source}` : ''}`, `عميل محتمل جديد: ${name ?? '?'}${raw.company ? ` (${raw.company})` : ''}`) };
      }
      case 'update_lead_status': {
        const c = await one('customers', raw.customer_id, 'name', ['The lead', 'العميل']);
        return { arguments: args, problems, summary: t(`Mark ${c?.name ?? 'lead'} as ${raw.status}`, `تغيير حالة ${c?.name ?? 'العميل'} إلى ${raw.status}`) };
      }
      case 'qualify_lead': {
        const c = await one('customers', raw.customer_id, 'name, lifecycle_stage', ['The lead', 'العميل']);
        if (c && !['lead', 'prospect'].includes(c.lifecycle_stage)) problems.push(t('This contact is already a customer.', 'جهة الاتصال عميل بالفعل.'));
        return { arguments: args, problems, summary: t(`Qualify ${c?.name ?? 'lead'}${raw.deal_title ? ` and open deal “${raw.deal_title}”${num(raw.deal_value) ? ` (${num(raw.deal_value)})` : ''}` : ''}`, `تأهيل ${c?.name ?? 'العميل'}${raw.deal_title ? ` وفتح صفقة «${raw.deal_title}»` : ''}`) };
      }
      case 'create_deal': {
        const c = await one('customers', raw.customer_id, 'name', ['The customer', 'العميل']);
        if (!str(raw.title)) problems.push(t('The deal needs a name.', 'الصفقة تحتاج اسمًا.'));
        return { arguments: args, problems, summary: t(`New deal “${raw.title ?? '?'}” with ${c?.name ?? '?'}${num(raw.value) ? ` · ${num(raw.value)}` : ''}`, `صفقة جديدة «${raw.title ?? '?'}» مع ${c?.name ?? '?'}`) };
      }
      case 'move_deal': {
        const d = await one('deals', raw.deal_id, 'title, stage', ['The deal', 'الصفقة']);
        const s = STAGE_LABEL[String(raw.stage)];
        if (!s) problems.push(t('Unknown stage.', 'مرحلة غير معروفة.'));
        if (raw.stage === 'lost' && !str(raw.lost_reason)) problems.push(t('Add why it was lost.', 'أضف سبب الخسارة.'));
        return { arguments: args, problems, summary: t(`Move “${d?.title ?? '?'}” to ${s?.[0] ?? raw.stage}`, `نقل «${d?.title ?? '?'}» إلى ${s?.[1] ?? raw.stage}`) };
      }
      case 'schedule_follow_up': case 'log_activity': {
        const c = raw.customer_id ? await one('customers', raw.customer_id, 'name', ['The contact', 'جهة الاتصال']) : null;
        if (tool === 'schedule_follow_up' && Number.isNaN(Date.parse(String(raw.due_at ?? '')))) problems.push(t('Pick when.', 'حدد الموعد.'));
        const when = tool === 'schedule_follow_up' && !Number.isNaN(Date.parse(String(raw.due_at))) ? new Date(String(raw.due_at)).toLocaleString(ar ? 'ar-EG' : 'en-GB', { timeZone: 'Africa/Cairo', dateStyle: 'medium', timeStyle: 'short' }) : '';
        return { arguments: args, problems, summary: tool === 'schedule_follow_up'
          ? t(`Follow-up “${raw.title ?? '?'}”${c ? ` with ${c.name}` : ''} · ${when}`, `متابعة «${raw.title ?? '?'}»${c ? ` مع ${c.name}` : ''} · ${when}`)
          : t(`Log ${raw.kind}: “${raw.title ?? '?'}”${c ? ` with ${c.name}` : ''}`, `تسجيل ${raw.kind}: «${raw.title ?? '?'}»${c ? ` مع ${c.name}` : ''}`) };
      }
      case 'complete_follow_up': {
        const a = await one('activities', raw.activity_id, 'title', ['The follow-up', 'المتابعة']);
        return { arguments: args, problems, summary: t(`Mark “${a?.title ?? '?'}” done`, `إنهاء «${a?.title ?? '?'}»`) };
      }
      case 'create_task': {
        if (!str(raw.title)) problems.push(t('The task needs a title.', 'المهمة تحتاج عنوانًا.'));
        // The project is optional: an id the model made up is dropped, and the card shows no project.
        const { data: p } = id(raw.project_id)
          ? await db.from('projects').select('name').eq('business_id', b).eq('id', raw.project_id as string).maybeSingle() : { data: null };
        if (!p) delete args.project_id;
        const person = await resolveTaskPerson(db, b, raw.assignee_user_id, raw.assignee_name);
        if (person.problem) problems.push(t(...person.problem));
        delete args.assignee_name;
        delete args.assignee_user_id;
        if (person.userId) args.assignee_user_id = person.userId;
        if (person.nameInTitle && str(raw.title) && !String(raw.title).includes(person.nameInTitle)) args.title = `${str(raw.title, 200)} (${person.nameInTitle})`;
        const who = person.label ? `${person.label}${person.nameInTitle ? t(', who has no login, so it stays on your list', '، وليس له حساب دخول لذلك تبقى في قائمتك') : ''}` : person.userId ? t('a team member', 'عضو في الفريق') : null;
        return { arguments: args, problems, summary: t(
          `Task: ${raw.title ?? '?'}${p ? ` · ${(p as any).name}` : ''}${who ? ` · for ${who}` : ''}${raw.due_date ? ` · due ${raw.due_date}` : ''}`,
          `مهمة: ${raw.title ?? '?'}${p ? ` · ${(p as any).name}` : ''}${who ? ` · لـ ${who}` : ''}${raw.due_date ? ` · ${raw.due_date}` : ''}`) };
      }
      case 'update_task_status': {
        const task = await one('tasks', raw.task_id, 'title, status', ['The task', 'المهمة']);
        if (!pick(raw.status, ENUMS.taskStatus)) problems.push(t('Pick a valid status.', 'اختر حالة صحيحة.'));
        return { arguments: args, problems, summary: t(`Move “${task?.title ?? '?'}” to ${raw.status}`, `نقل «${task?.title ?? '?'}» إلى ${raw.status}`) };
      }
      case 'create_recurring_invoice': {
        const c = await one('customers', raw.customer_id, 'name', ['The customer', 'العميل']);
        const items = lines(raw.items);
        if (!items) problems.push(t('Each line needs a description, a quantity and a price.', 'كل بند يحتاج وصفًا وكمية وسعرًا.'));
        const f = pick(raw.frequency, ENUMS.frequency);
        if (!f) problems.push(t('Pick weekly, monthly, quarterly or yearly.', 'اختر أسبوعي أو شهري أو ربع سنوي أو سنوي.'));
        const start = date(raw.start_date) ?? businessToday();
        if (start < businessToday()) problems.push(t('Start today or later.', 'ابدأ اليوم أو بعده.'));
        args.start_date = start;
        const amount = (items ?? []).reduce((a, i) => a + i.quantity * i.unitPrice, 0);
        const fl = FREQ_LABEL[f ?? 'monthly'];
        return { arguments: args, problems, summary: t(`Invoice ${c?.name ?? '?'} ${amount} (before VAT) ${fl[0]} from ${start}`, `فاتورة لـ ${c?.name ?? '?'} بقيمة ${amount} (قبل الضريبة) ${fl[1]} من ${start}`) };
      }
      case 'set_recurring_invoice_status': {
        const r = await one('recurring_invoices', raw.recurring_id, 'name, status', ['The recurring invoice', 'الفاتورة الدورية']);
        const st = pick(raw.status, ENUMS.recurringStatus);
        if (!st) problems.push(t('Pick active or paused.', 'اختر تشغيل أو إيقاف مؤقت.'));
        if (r?.status === 'ended') problems.push(t('This schedule has ended.', 'انتهى هذا الجدول.'));
        return { arguments: args, problems, summary: t(`${st === 'paused' ? 'Pause' : 'Resume'} the recurring invoice “${r?.name ?? '?'}”`, `${st === 'paused' ? 'إيقاف' : 'تشغيل'} الفاتورة الدورية «${r?.name ?? '?'}»`) };
      }
      case 'set_budget': {
        const amount = num(raw.amount);
        if (!(amount !== undefined && Number.isFinite(amount) && amount > 0)) problems.push(t('Give a budget above 0.', 'أدخل ميزانية أكبر من صفر.'));
        const cat = str(raw.category, 60) ?? null;
        const { data: existing } = await db.from('expense_budgets').select('category, amount').eq('business_id', b);
        const same: any = sameBudget(existing ?? [], cat);
        const from = same ? t(` (now ${same.amount})`, ` (حاليًا ${same.amount})`) : '';
        return { arguments: args, problems, summary: t(`Set the monthly budget for ${cat ?? 'all spending'} to ${amount ?? '?'}${from}`, `ضبط الميزانية الشهرية لـ ${cat ?? 'كل المصروفات'} على ${amount ?? '?'}${from}`) };
      }
      case 'set_customer_reminders': {
        const c = await one('customers', raw.customer_id, 'name', ['The customer', 'العميل']);
        if (typeof raw.enabled !== 'boolean') problems.push(t('Say whether to send reminders or stop them.', 'حدد هل نرسل التذكيرات أم نوقفها.'));
        return { arguments: args, problems, summary: raw.enabled === false
          ? t(`Stop automatic payment reminders to ${c?.name ?? '?'}`, `إيقاف تذكيرات الدفع التلقائية لـ ${c?.name ?? '?'}`)
          : t(`Send automatic payment reminders to ${c?.name ?? '?'}`, `تفعيل تذكيرات الدفع التلقائية لـ ${c?.name ?? '?'}`) };
      }
      case 'start_project_from_deal': {
        const d = await one('deals', raw.deal_id, 'title, stage', ['The deal', 'الصفقة']);
        if (d?.stage === 'lost') problems.push(t('This deal was lost.', 'هذه الصفقة خاسرة.'));
        const { data: existing } = await db.from('projects').select('name').eq('business_id', b).eq('deal_id', id(raw.deal_id) ?? '00000000-0000-0000-0000-000000000000').limit(1);
        if (existing?.length) problems.push(t(`It already has a project: “${(existing[0] as any).name}”.`, `لها مشروع بالفعل: «${(existing[0] as any).name}».`));
        const name = str(raw.name, 200) ?? d?.title ?? '?';
        return { arguments: args, problems, summary: t(`Start the project “${name}” from the deal “${d?.title ?? '?'}”`, `بدء مشروع «${name}» من صفقة «${d?.title ?? '?'}»`) };
      }
      case 'add_task_comment': {
        const task = await one('tasks', raw.task_id, 'title', ['The task', 'المهمة']);
        if (!str(raw.body, 4000)) problems.push(t('The comment is empty.', 'التعليق فارغ.'));
        return { arguments: args, problems, summary: t(`Comment on “${task?.title ?? '?'}”: “${String(raw.body ?? '').slice(0, 120)}”`, `تعليق على «${task?.title ?? '?'}»: «${String(raw.body ?? '').slice(0, 120)}»`) };
      }
      case 'decide_leave': {
        const l = await one('leave_requests', raw.leave_id, 'kind, start_date, end_date, status', ['The leave request', 'طلب الإجازة']);
        if (l && l.status !== 'pending') problems.push(t('This request was already decided.', 'تم البت في هذا الطلب.'));
        return { arguments: args, problems, summary: t(`${raw.decision === 'approved' ? 'Approve' : 'Reject'} ${l?.kind ?? ''} leave ${l?.start_date ?? ''} → ${l?.end_date ?? ''}`, `${raw.decision === 'approved' ? 'الموافقة على' : 'رفض'} إجازة ${l?.start_date ?? ''} → ${l?.end_date ?? ''}`) };
      }
      case 'assign_conversation': {
        const c = await one('social_conversations', raw.conversation_id, 'display_name, platform', ['The chat', 'المحادثة']);
        const { data: m } = await db.from('business_members').select('display_name, role').eq('business_id', b)
          .eq('user_id', id(raw.user_id) ?? '00000000-0000-0000-0000-000000000000').maybeSingle();
        if (!m || !['owner', 'admin', 'sales'].includes((m as any).role)) problems.push(t('That person cannot take chats.', 'هذا الشخص لا يستقبل المحادثات.'));
        const who = (m as any)?.display_name || t('a team member', 'عضو في الفريق');
        return { arguments: args, problems, summary: t(`Give ${c?.display_name ?? 'the'} chat to ${who}`, `إسناد محادثة ${c?.display_name ?? ''} إلى ${who}`) };
      }
      case 'reply_to_chat': {
        const c = await one('social_conversations', raw.conversation_id, 'display_name, platform', ['The chat', 'المحادثة']);
        if (!str(raw.text, 4096)) problems.push(t('The reply is empty.', 'الرد فارغ.'));
        return { arguments: args, problems, summary: t(`Reply to ${c?.display_name ?? 'customer'} on ${c?.platform ?? 'chat'}: “${String(raw.text ?? '').slice(0, 120)}”`, `رد على ${c?.display_name ?? 'العميل'}: «${String(raw.text ?? '').slice(0, 120)}»`) };
      }
      case 'adjust_stock': {
        const p = await one('products', raw.product_id, 'name, stock_qty, track_stock', ['The product', 'المنتج']);
        const qty = num(raw.qty_change);
        if (qty === undefined || !Number.isFinite(qty) || qty === 0) problems.push(t('Give a non-zero quantity change.', 'أدخل تغييرًا في الكمية غير صفري.'));
        const reason = pick(raw.reason, ['purchase', 'adjustment', 'return'], 'adjustment') as string;
        const after = p ? (Number(p.stock_qty) + (qty ?? 0)) : null;
        return { arguments: args, problems, summary: t(
          `${qty && qty > 0 ? 'Add' : 'Remove'} ${Math.abs(qty ?? 0)} units ${qty && qty > 0 ? 'to' : 'from'} “${p?.name ?? '?'}” (${reason})${after !== null ? ` → ${after} in stock` : ''}`,
          `${qty && qty > 0 ? 'إضافة' : 'خصم'} ${Math.abs(qty ?? 0)} وحدة ${qty && qty > 0 ? 'من' : 'إلى'} «${p?.name ?? '?'}» (${reason})${after !== null ? ` → ${after}` : ''}`) };
      }
      case 'create_proposal': {
        const title = str(raw.title, 200);
        if (!title) problems.push(t('Proposal title is required.', 'عنوان العرض مطلوب.'));
        const items: any[] = Array.isArray(raw.items) ? raw.items : [];
        if (!items.length) problems.push(t('At least one line item is required.', 'مطلوب سطر واحد على الأقل.'));
        const customer = raw.customer_id ? await one('customers', raw.customer_id as string, 'id, name', ['The customer', 'العميل']) : null;
        const total = items.reduce((s: number, it: any) => s + (Number(it.unit_price ?? 0) * Number(it.quantity ?? 0)), 0);
        return { arguments: args, problems, summary: t(
          `Create proposal “${title ?? '?'}”${customer ? ` for ${(customer as any).name}` : ''} — ${items.length} item(s), total ${total.toFixed(2)} ${str(raw.currency, 10) ?? 'EGP'}`,
          `إنشاء عرض سعر «${title ?? '?'}»${customer ? ` لـ ${(customer as any).name}` : ''} — ${items.length} بند، الإجمالي ${total.toFixed(2)} ${str(raw.currency, 10) ?? 'EGP'}`) };
      }
    }
  }

  /** Runs the confirmed action through the same services (and RLS) a person uses. */
  async execute(token: string, userId: string, b: string, tool: AgentAction, a: Record<string, any>,
    opts: { auto?: boolean; channelAuto?: boolean; callId?: string; actor?: 'user' | 'system' } = {}): Promise<unknown> {
    if (isBusinessAction(tool)) return this.runBusiness(token, userId, b, tool, a, opts);
    switch (tool) {
      case 'create_lead':
        return this.customers.create(token, b, {
          name: need(str(a.name, 160), 'name'), phone: str(a.phone, 40), email: str(a.email, 160), company: str(a.company, 160), source: pick(a.source, ENUMS.source),
          lifecycleStage: 'lead', leadStatus: 'new', estimatedValue: num(a.estimated_value) ?? null, notes: str(a.notes, 1000), ownerUserId: userId,
        } as any);
      case 'update_lead_status':
        return this.customers.update(token, b, need(id(a.customer_id), 'record'), { leadStatus: need(pick(a.status, ENUMS.status), 'status') } as any);
      case 'qualify_lead':
        return this.crm.convertLead(token, b, need(id(a.customer_id), 'record'), { companyName: str(a.company_name, 160), dealTitle: str(a.deal_title, 200), dealValue: num(a.deal_value) });
      case 'create_deal':
        return this.crm.createDeal(token, userId, b, { title: need(str(a.title, 200), 'title'), customerId: need(id(a.customer_id), 'customer'), value: num(a.value) ?? 0, expectedClose: str(a.expected_close, 10) ?? null, ownerUserId: userId } as any);
      case 'move_deal':
        return this.crm.moveDeal(token, b, need(id(a.deal_id), 'record'), { stage: need(pick(a.stage, ENUMS.stage), 'stage'), lostReason: str(a.lost_reason, 300) } as any, userId);
      case 'schedule_follow_up':
        return this.crm.createActivity(token, userId, b, { title: need(str(a.title, 200), 'title'), kind: pick(a.kind, ENUMS.followKind, 'follow_up'), body: str(a.notes, 4000), customerId: id(a.customer_id), dealId: id(a.deal_id), dueAt: when(a.due_at) } as any);
      case 'log_activity':
        return this.crm.createActivity(token, userId, b, { title: need(str(a.title, 200), 'title'), kind: pick(a.kind, ENUMS.logKind, 'note'), body: str(a.notes, 4000), customerId: id(a.customer_id), dealId: id(a.deal_id), logged: true } as any);
      case 'complete_follow_up':
        return this.crm.updateActivity(token, b, need(id(a.activity_id), 'record'), { done: true } as any);
      case 'create_task': {
        const est = num(a.estimate_minutes);
        return this.work.createTask(token, userId, b, {
          title: need(str(a.title, 300), 'title'), description: str(a.description, 4000), priority: pick(a.priority, ENUMS.priority, 'medium'),
          dueDate: date(a.due_date), startDate: date(a.start_date), projectId: id(a.project_id),
          assigneeUserId: id(a.assignee_user_id) ?? userId,
          estimateMinutes: est !== undefined && Number.isInteger(est) && est >= 0 && est <= 100000 ? est : null,
        } as any);
      }
      case 'update_task_status':
        return this.work.updateTask(token, b, need(id(a.task_id), 'record'), { status: need(pick(a.status, ENUMS.taskStatus), 'status') } as any);
      case 'create_recurring_invoice': {
        const items = need(lines(a.items), 'items');
        return this.recurring.create(token, b, {
          customerId: need(id(a.customer_id), 'customer'), name: str(a.name, 120) ?? items[0].description.slice(0, 120),
          items: items as any, frequency: need(pick(a.frequency, ENUMS.frequency), 'frequency') as any,
          startDate: date(a.start_date) ?? businessToday(), issueAs: a.issue_as === 'draft' ? 'draft' : 'sent',
          dueDays: Number.isInteger(num(a.due_days)) && (num(a.due_days) as number) >= 0 && (num(a.due_days) as number) <= 365 ? num(a.due_days) : undefined,
          maxOccurrences: Number.isInteger(num(a.max_occurrences)) && (num(a.max_occurrences) as number) >= 1 ? num(a.max_occurrences) : undefined,
        } as any);
      }
      case 'set_recurring_invoice_status':
        return this.recurring.update(token, b, need(id(a.recurring_id), 'record'), { status: need(pick(a.status, ENUMS.recurringStatus), 'status') as any });
      case 'set_budget': {
        const amount = num(a.amount);
        if (!(amount !== undefined && Number.isFinite(amount) && amount > 0)) throw new BadRequestException('Missing or invalid amount.');
        const cat = str(a.category, 60) ?? null;
        const pct = num(a.alert_pct);
        const alertPct = pct !== undefined && Number.isInteger(pct) && pct >= 50 && pct <= 100 ? pct : undefined;
        // Same category (any case) → update that budget; otherwise add one.
        const { data } = await this.supabase.forUser(token).from('expense_budgets').select('id, category').eq('business_id', b);
        const same: any = sameBudget(data ?? [], cat);
        return same ? this.budgets.update(token, b, same.id, { amount, alertPct, active: true })
          : this.budgets.create(token, b, { category: cat, amount, alertPct });
      }
      case 'set_customer_reminders':
        if (typeof a.enabled !== 'boolean') throw new BadRequestException('Missing or invalid enabled.');
        return this.customers.update(token, b, need(id(a.customer_id), 'record'), { paymentReminders: a.enabled } as any);
      case 'start_project_from_deal':
        return this.crm.dealToProject(token, b, need(id(a.deal_id), 'record'), { name: str(a.name, 200), startDate: date(a.start_date) ?? undefined, dueDate: date(a.due_date) ?? undefined });
      case 'add_task_comment':
        return this.work.addComment(token, userId, b, need(id(a.task_id), 'record'), { body: need(str(a.body, 4000), 'comment') });
      case 'decide_leave':
        return this.hr.decideLeave(token, b, need(id(a.leave_id), 'record'), { decision: need(pick(a.decision, ENUMS.decision), 'decision') } as any);
      case 'assign_conversation':
        return this.social.updateConversation(token, b, need(id(a.conversation_id), 'record'), { assignedUserId: need(id(a.user_id), 'person') });
      case 'reply_to_chat':
        return this.social.send(token, userId, b, need(id(a.conversation_id), 'record'), need(str(a.text, 4096), 'text'));
      case 'adjust_stock': {
        const qty = num(a.qty_change);
        if (qty === undefined || !Number.isFinite(qty) || qty === 0) throw new BadRequestException('Missing or invalid qty_change.');
        return this.commerce.addStock(token, b, {
          productId: need(id(a.product_id), 'product'),
          qtyChange: qty,
          reason: (pick(a.reason, ['purchase', 'adjustment', 'return'], 'adjustment') as any),
          note: str(a.note, 500),
        });
      }
      case 'create_proposal': {
        const rawItems: any[] = Array.isArray(a.items) ? a.items : [];
        return this.proposals.create(token, userId, b, {
          title: need(str(a.title, 200), 'title'),
          customerId: id(a.customer_id) ?? undefined,
          dealId: id(a.deal_id) ?? undefined,
          currency: (a.currency as any) ?? 'EGP',
          discount: num(a.discount) ?? 0,
          validUntil: str(a.valid_until, 10) ?? undefined,
          notes: str(a.notes, 2000) ?? undefined,
          items: rawItems.map((it: any) => ({
            description: need(str(it.description, 300), 'item description'),
            quantity: need(num(it.quantity), 'quantity'),
            unitPrice: need(num(it.unit_price), 'unit price'),
          })),
        });
      }
      default:
        throw new BadRequestException(`Unknown action: ${tool}`);
    }
  }

  // ── Autonomous business agent tools ───────────────────────────────────────────

  private async memberRole(db: ReturnType<SupabaseService['forUser']>, b: string, userId: string): Promise<string | null> {
    const { data } = await db.from('business_members').select('role').eq('business_id', b).eq('user_id', userId).maybeSingle();
    return ((data as any)?.role as string | undefined) ?? null;
  }

  /** The signed-in person's role. The guard already verified the JWT; we only read its subject. */
  private async memberRoleByToken(db: ReturnType<SupabaseService['forUser']>, b: string, token: string): Promise<string | null> {
    try {
      const sub = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))?.sub;
      return typeof sub === 'string' && UUID_RE.test(sub) ? this.memberRole(db, b, sub) : null;
    } catch {
      return null;
    }
  }

  /** The AI brief (business_profiles): autonomy level, playbook, website. Missing row/table → safe defaults. */
  private async profileOf(db: ReturnType<SupabaseService['forUser']>, b: string) {
    try {
      const { data } = await db.from('business_profiles').select('ai_autonomy, sales_playbook, website_url').eq('business_id', b).maybeSingle();
      return { autonomy: autonomyLevel((data as any)?.ai_autonomy), playbook: ((data as any)?.sales_playbook ?? {}) as Record<string, unknown>, websiteUrl: ((data as any)?.website_url ?? null) as string | null };
    } catch {
      return { autonomy: 'approve' as Autonomy, playbook: {} as Record<string, unknown>, websiteUrl: null };
    }
  }

  private async workloadMembers(token: string, b: string): Promise<WorkloadMember[]> {
    const w: any = await this.work.workload(token, b);
    const members: WorkloadMember[] = Array.isArray(w?.members) ? w.members : [];
    const { data } = await this.supabase.forUser(token).from('business_members').select('user_id, job_title').eq('business_id', b)
      .then((r: any) => r, () => ({ data: null }));
    const titles = new Map<string, string>(((data ?? []) as any[]).filter((r) => r?.user_id && r?.job_title).map((r) => [r.user_id, r.job_title]));
    return members.map((m) => ({ ...m, jobTitle: m.jobTitle ?? titles.get(m.userId) ?? null }));
  }

  private service<T>(cls: new (...args: any[]) => T): T {
    const svc = this.moduleRef?.get(cls, { strict: false });
    if (!svc) throw new BadRequestException('This action is not available right now.');
    return svc;
  }

  /** Looks the referenced records up through RLS so the card names real things; adds `_idem` and server-chosen values. */
  private async prepareBusiness(token: string, b: string, tool: BusinessAction, raw: Record<string, unknown>, ar: boolean) {
    const t = (en: string, a: string) => (ar ? a : en);
    const db = this.supabase.forUser(token);
    const problems: string[] = [];
    const args: Record<string, unknown> = { ...raw, _idem: idemKey(b, tool, raw) };
    const one = async (table: string, rid: unknown, cols: string, label: [string, string]) => {
      if (!id(rid)) { problems.push(t(`${label[0]} was not identified.`, `لم يتم تحديد ${label[1]}.`)); return null; }
      const { data } = await db.from(table).select(cols).eq('business_id', b).eq('id', rid as string).maybeSingle();
      if (!data) problems.push(t(`${label[0]} was not found.`, `لم يتم العثور على ${label[1]}.`));
      return data as any;
    };
    const profile = await this.profileOf(db, b);
    const autonomy = autonomyFor(tool, profile.autonomy, raw, profile.playbook);
    const risk = AGENT_ACTION_POLICY[tool].risk;
    const done = (summary: string) => ({ arguments: args, problems, summary, autonomy, risk });

    switch (tool) {
      case 'create_service': {
        const name = str(raw.name, 200);
        const price = num(raw.price);
        if (!name) problems.push(t('The service needs a name.', 'الخدمة تحتاج اسمًا.'));
        if (!(price !== undefined && Number.isFinite(price) && price >= 0)) problems.push(t('Give a price (0 or more).', 'أدخل سعرًا (صفر أو أكثر).'));
        if (name) {
          const { data } = await db.from('products').select('id, name').eq('business_id', b).ilike('name', name.replace(/[%_]/g, '')).limit(1);
          if (data?.length) problems.push(t(`“${(data[0] as any).name}” already exists.`, `«${(data[0] as any).name}» موجودة بالفعل.`));
        }
        return done(t(`New service “${name ?? '?'}” at ${price ?? '?'}`, `خدمة جديدة «${name ?? '?'}» بسعر ${price ?? '?'}`));
      }
      case 'draft_social_post': {
        const message = str(raw.message, 2200);
        const mode = pick(raw.mode, ['draft', 'schedule', 'publish'], 'draft') as string;
        args.mode = mode;
        if (!message) problems.push(t('The post is empty.', 'المنشور فارغ.'));
        if (mode !== 'draft' && !['owner', 'admin'].includes((await this.memberRoleByToken(db, b, token)) ?? '')) {
          problems.push(t('Only the owner or an admin can publish or schedule. Save it as a draft.', 'النشر أو الجدولة للمالك أو المدير فقط. احفظه كمسودة.'));
        }
        if (mode === 'schedule' && !(Date.parse(String(raw.scheduled_at ?? '')) > Date.now())) problems.push(t('Pick a future time to schedule it.', 'اختر وقتًا قادمًا للجدولة.'));
        // Grounding: every price in the caption must be a real catalog price. Prices seen only on the website are
        // not quotable until the owner adds them as services (A9 T2).
        const prices = pricesIn(message ?? '');
        if (prices.length) {
          const { data: prods } = await db.from('products').select('unit_price').eq('business_id', b).eq('is_active', true).limit(500);
          const known = new Set((prods ?? []).map((p: any) => Number(p.unit_price)));
          for (const n of prices.filter((x) => !known.has(x)).slice(0, 5)) {
            problems.push(t(`The price ${n.toLocaleString('en-US')} is not one of your services. Use a real price (or add the service first).`, `السعر ${n} ليس من أسعار خدماتك. استخدم سعرًا حقيقيًا أو أضف الخدمة أولًا.`));
          }
        }
        const { data: chans } = await db.from('social_channels').select('id, platform, status, display_name').eq('business_id', b).eq('status', 'active');
        const pages = (chans ?? []).filter((c: any) => c.platform !== 'whatsapp');
        const chosen = Array.isArray(raw.channel_ids) ? (raw.channel_ids as unknown[]).map(id).filter(Boolean) as string[] : [];
        if (chosen.some((c) => !pages.find((p: any) => p.id === c))) problems.push(t('Pick your connected Facebook Page or Instagram account.', 'اختر صفحة فيسبوك أو حساب انستجرام المتصل.'));
        if (mode !== 'draft' && !chosen.length && !pages.length) problems.push(t('Connect a Facebook Page or Instagram account first.', 'اربط صفحة فيسبوك أو حساب انستجرام أولًا.'));
        const where = mode === 'draft' ? t('draft', 'مسودة') : mode === 'schedule' ? t(`scheduled ${raw.scheduled_at}`, `مجدول ${raw.scheduled_at}`) : t('publish now', 'نشر الآن');
        return done(t(`Post (${where}): “${(message ?? '').slice(0, 120)}”`, `منشور (${where}): «${(message ?? '').slice(0, 120)}»`));
      }
      case 'send_payment_link': {
        let inv: any = null;
        let draft: { amount: number | null; currency: string; who: string | null } | null = null;
        const card = isRaqimoSeller({ website_url: profile.websiteUrl }, profile.playbook);
        if (raw.invoice_id) inv = await one('invoices', raw.invoice_id, 'id, invoice_number, total, balance_due, currency, status', ['The invoice', 'الفاتورة']);
        else if (raw.deal_id) {
          const d = await one('deals', raw.deal_id, 'title, value, currency_code, customer_id, invoice_id, stage', ['The deal', 'الصفقة']);
          if (d?.stage === 'lost') problems.push(t('This deal was lost.', 'هذه الصفقة خاسرة.'));
          if (d?.invoice_id) { inv = await one('invoices', d.invoice_id, 'id, invoice_number, total, balance_due, currency, status', ['The invoice', 'الفاتورة']); args.invoice_id = d.invoice_id; }
          else if (d) {
            // G4: no invoice yet → a draft for the lead from the deal value (or the offer's own price).
            const price = Number(d.value) > 0 ? Number(d.value) : (await this.offerPrice(db, b, profile, raw.offer))?.price ?? null;
            if (!d.customer_id) problems.push(t('Link the deal to a customer first.', 'اربط الصفقة بعميل أولًا.'));
            if (!price) problems.push(t('Set the deal value first.', 'حدد قيمة الصفقة أولًا.'));
            draft = { amount: price, currency: d.currency_code ?? 'EGP', who: null };
          }
        } else if (raw.customer_id) {
          const c = await one('customers', raw.customer_id, 'name', ['The lead', 'العميل']);
          const price = (await this.offerPrice(db, b, profile, raw.offer))?.price ?? null;
          if (!price) problems.push(t('Set a price for this offer first (Products & services or the sales playbook).', 'حدد سعر العرض أولًا (المنتجات والخدمات أو خطة المبيعات).'));
          draft = { amount: price, currency: 'EGP', who: c?.name ?? null };
        } else problems.push(t('Say which lead, invoice or deal.', 'حدد العميل أو الفاتورة أو الصفقة.'));
        if (inv?.status === 'paid') problems.push(t('This invoice is already paid.', 'هذه الفاتورة مدفوعة بالفعل.'));
        if (inv?.status === 'void') problems.push(t('This invoice is void.', 'هذه الفاتورة ملغاة.'));
        const how = card ? t('(test mode)', '(وضع تجريبي)') : t('(invoice pay page)', '(صفحة دفع الفاتورة)');
        if (draft) {
          return done(t(`Invoice ${draft.amount ?? '?'} ${draft.currency}${draft.who ? ` for ${draft.who}` : ''} + payment link ${how}`,
            `فاتورة ${draft.amount ?? '?'} ${draft.currency}${draft.who ? ` لـ ${draft.who}` : ''} + رابط دفع ${how}`));
        }
        return done(t(`Payment link for ${inv?.invoice_number ?? '?'} · ${inv?.balance_due ?? inv?.total ?? '?'} ${inv?.currency ?? ''} ${how}`,
          `رابط دفع للفاتورة ${inv?.invoice_number ?? '?'} · ${inv?.balance_due ?? inv?.total ?? '?'} ${inv?.currency ?? ''} ${how}`));
      }
      case 'close_deal': {
        const d = await one('deals', raw.deal_id, 'title, stage, value, currency_code, customer_id, invoice_id', ['The deal', 'الصفقة']);
        if (d?.stage === 'lost') problems.push(t('This deal was lost.', 'هذه الصفقة خاسرة.'));
        if (d && !d.customer_id) problems.push(t('Link the deal to a customer first.', 'اربط الصفقة بعميل أولًا.'));
        if (d && !d.invoice_id && !(Number(d.value) > 0)) problems.push(t('Set the deal value first.', 'حدد قيمة الصفقة أولًا.'));
        const link = raw.send_link === false ? '' : t(' + payment link (test mode)', ' + رابط دفع (وضع تجريبي)');
        return done(t(`Close “${d?.title ?? '?'}”: ${d?.invoice_id ? 'use its invoice' : `invoice ${d?.value ?? '?'} ${d?.currency_code ?? ''}`}${link}${raw.mark_won ? ' · mark won' : ''}`,
          `إقفال «${d?.title ?? '?'}»: ${d?.invoice_id ? 'فاتورتها الحالية' : `فاتورة ${d?.value ?? '?'} ${d?.currency_code ?? ''}`}${link}${raw.mark_won ? ' · تم الفوز' : ''}`));
      }
      case 'assign_task_smart': {
        const title = str(raw.title, 300);
        if (!title) problems.push(t('The task needs a title.', 'المهمة تحتاج عنوانًا.'));
        const p = raw.project_id ? await one('projects', raw.project_id, 'name', ['The project', 'المشروع']) : null;
        const who = pickAssignee(await this.workloadMembers(token, b), str(raw.role, 40));
        if (!who) problems.push(t('Nobody on the team can take it.', 'لا يوجد أحد في الفريق لاستلامها.'));
        args._pick = who;
        return done(t(`Task: ${title ?? '?'}${p ? ` · ${p.name}` : ''} → ${who?.name ?? '?'} (${who?.reason ?? ''})${raw.due_date ? ` · due ${raw.due_date}` : ''}`,
          `مهمة: ${title ?? '?'}${p ? ` · ${p.name}` : ''} ← ${who?.name ?? '?'}${raw.due_date ? ` · ${raw.due_date}` : ''}`));
      }
      case 'invite_employee': {
        const email = str(raw.email, 160)?.toLowerCase();
        const err = AgentActionsService.inviteProblem(email, raw.role);
        if (err) problems.push(t(err[0], err[1]));
        if (!str(raw.display_name, 120)) problems.push(t('Give their name.', 'أدخل الاسم.'));
        return done(t(`Add ${str(raw.display_name, 120) ?? '?'} <${email ?? '?'}> as ${raw.role}`, `إضافة ${str(raw.display_name, 120) ?? '?'} <${email ?? '?'}> بدور ${raw.role}`));
      }
      case 'notify_owner': {
        if (!str(raw.title, 120)) problems.push(t('The note needs a title.', 'التنبيه يحتاج عنوانًا.'));
        if (raw.href !== undefined && !AgentActionsService.appPath(raw.href)) problems.push(t('Links must be inside Raqimo.', 'الروابط يجب أن تكون داخل رقيمو.'));
        return done(t(`Notify the owner: “${str(raw.title, 120) ?? '?'}”`, `تنبيه صاحب النشاط: «${str(raw.title, 120) ?? '?'}»`));
      }
      case 'update_lead_qualification': {
        const c = await one('customers', raw.customer_id, 'name, lifecycle_stage', ['The lead', 'العميل']);
        if (raw.deal_id) await one('deals', raw.deal_id, 'title', ['The deal', 'الصفقة']);
        const q = qualify(raw.answers, { profile: { website_url: profile.websiteUrl }, playbook: profile.playbook, notFit: str(raw.not_fit_reason, 300) });
        if (!Object.keys(q.answers).length && !raw.not_fit_reason) problems.push(t('Nothing to record.', 'لا يوجد ما يُسجَّل.'));
        return done(t(`${c?.name ?? 'Lead'}: ${q.fit} (${q.fitScore}/100) · ${q.stage}${q.recommendedOffer ? ` · ${q.recommendedOffer}` : ''}`,
          `${c?.name ?? 'العميل'}: ${q.fit} (${q.fitScore}/100) · ${q.stage}${q.recommendedOffer ? ` · ${q.recommendedOffer}` : ''}`));
      }
      case 'send_trial_link': {
        if (!isRaqimoSeller({ website_url: profile.websiteUrl }, profile.playbook)) {
          problems.push(t('Trial links are for selling Raqimo plans. Use a payment link for your own invoices.', 'روابط التجربة لبيع باقات رقيمو فقط. استخدم رابط دفع لفواتيرك.'));
        }
        const plan = pick(raw.plan, PLAN_IDS, 'pro') as string;
        args.plan = plan;
        const c = raw.customer_id ? await one('customers', raw.customer_id, 'name', ['The lead', 'العميل']) : null;
        return done(t(`Send ${c?.name ?? 'the lead'} the free 7-day trial sign-up link (${plan}${raw.social_setup ? ' + Social setup' : ''})`,
          `إرسال رابط التجربة المجانية 7 أيام لـ ${c?.name ?? 'العميل'} (${plan}${raw.social_setup ? ' + إعداد السوشيال' : ''})`));
      }
      case 'request_discount_approval': {
        const kind = pick(raw.kind, ['percent', 'amount', 'annual', 'other'], 'other') as string;
        const value = num(raw.value);
        const pre = approvedDiscount(profile.playbook, kind, value);
        args._preapproved = pre;
        if (!str(raw.requested, 300)) problems.push(t('Say what the lead asked for.', 'اكتب ما طلبه العميل.'));
        const c = raw.customer_id ? await one('customers', raw.customer_id, 'name', ['The lead', 'العميل']) : null;
        return done(pre
          ? t(`Pre-approved offer “${pre.name}” matches — no approval needed`, `العرض المعتمد «${pre.name}» يناسب — لا يحتاج موافقة`)
          : t(`Ask the owner to approve: ${str(raw.requested, 300) ?? '?'}${c ? ` for ${c.name}` : ''}`, `طلب موافقة صاحب النشاط: ${str(raw.requested, 300) ?? '?'}${c ? ` لـ ${c.name}` : ''}`));
      }
      case 'approve_discount': {
        if (raw.deal_id) await one('deals', raw.deal_id, 'title', ['The deal', 'الصفقة']);
        if (!str(raw.requested, 300)) problems.push(t('Nothing to approve.', 'لا يوجد ما يُعتمد.'));
        return done(t(`Approve discount: ${str(raw.requested, 300) ?? '?'}`, `اعتماد خصم: ${str(raw.requested, 300) ?? '?'}`));
      }
      case 'hand_off_to_human': {
        const scenario = handoffScenario(raw.reason);
        args.scenario = scenario;
        const c = raw.conversation_id ? await one('social_conversations', raw.conversation_id, 'display_name', ['The chat', 'المحادثة']) : null;
        return done(t(`Hand ${c?.display_name ?? 'the chat'} to a person (${scenario}) and tell the owner`, `تحويل ${c?.display_name ?? 'المحادثة'} لشخص (${scenario}) وإبلاغ صاحب النشاط`));
      }
      case 'start_onboarding': {
        const d = await one('deals', raw.deal_id, 'title, stage', ['The deal', 'الصفقة']);
        if (d?.stage === 'lost') problems.push(t('This deal was lost.', 'هذه الصفقة خاسرة.'));
        const items = await this.templateFor(db, b, str(raw.trigger, 20) ?? 'deal_won');
        return done(t(`Start “${str(raw.name, 200) ?? d?.title ?? '?'}”: project + ${items.length} onboarding tasks, each to the right role`,
          `بدء «${str(raw.name, 200) ?? d?.title ?? '?'}»: مشروع + ${items.length} مهام بدء العمل لكل دور`));
      }
    }
  }

  static readonly TEST_EMAIL_DOMAIN = 'raqimo.test';
  private static readonly INVITE_ROLES = ['accountant', 'sales', 'staff', 'courier', 'cashier', 'viewer'];

  /** The agent may only create test accounts (@raqimo.test) and never admins. */
  static inviteProblem(email: string | undefined, role: unknown): [string, string] | null {
    if (!email || !/^[^@\s]+@[^@\s]+$/.test(email)) return ['Give a valid e-mail.', 'أدخل بريدًا صحيحًا.'];
    if (process.env.AI_AGENT_INVITE_ANY_DOMAIN !== 'true' && !email.endsWith(`@${AgentActionsService.TEST_EMAIL_DOMAIN}`)) {
      return [`The AI can only add test accounts (@${AgentActionsService.TEST_EMAIL_DOMAIN}). Add real people from Team.`, `يمكن للذكاء الاصطناعي إضافة حسابات تجريبية فقط (@${AgentActionsService.TEST_EMAIL_DOMAIN}). أضف الأشخاص الحقيقيين من صفحة الفريق.`];
    }
    if (typeof role !== 'string' || !AgentActionsService.INVITE_ROLES.includes(role)) return ['Pick a role (not admin).', 'اختر دورًا (غير المدير).'];
    return null;
  }

  static appPath(v: unknown): string | null {
    return typeof v === 'string' && /^\/app(\/[a-z0-9-]+)*(\?[a-zA-Z0-9=&_-]*)?$/.test(v) && v.length <= 200 ? v : null;
  }

  private async templateFor(db: ReturnType<SupabaseService['forUser']>, b: string, trigger: string): Promise<TemplateItem[]> {
    try {
      const { data } = await db.from('task_templates').select('items').eq('business_id', b).eq('trigger', trigger).eq('active', true)
        .order('created_at', { ascending: true }).limit(1);
      return templateItems((data as any)?.[0]?.items) ?? DEFAULT_ONBOARDING;
    } catch {
      return DEFAULT_ONBOARDING;
    }
  }

  /** Role check + autonomy + idempotency + audit around every business-agent write. */
  private async runBusiness(token: string, userId: string, b: string, tool: BusinessAction, a: Record<string, any>, opts: { auto?: boolean; channelAuto?: boolean; callId?: string; actor?: 'user' | 'system' }) {
    const db = this.supabase.forUser(token);
    const role = await this.memberRole(db, b, userId);
    if (!AGENT_ACTION_POLICY[tool].roles.includes(role ?? '')) throw new ForbiddenException('Your role cannot run this action.');
    const profile = await this.profileOf(db, b);
    const level = autonomyFor(tool, profile.autonomy, a, profile.playbook, { channelAuto: opts.channelAuto });
    if (opts.auto && level !== 'auto') throw new ForbiddenException('This action needs a person to approve it.');

    const key = typeof a._idem === 'string' && /^[0-9a-f]{32}$/.test(a._idem) ? a._idem : idemKey(b, tool, a);
    const since = new Date(Date.now() - 10 * 60_000).toISOString();
    const { data: prior } = await db.from('ai_tool_calls').select('id, result').eq('business_id', b).eq('tool_name', tool)
      .eq('status', 'executed').eq('arguments->>_idem', key).gte('executed_at', since).limit(1)
      .then((r: any) => r, () => ({ data: null }));
    if (prior?.length && (prior[0] as any).result) {
      return { ...((prior[0] as any).result as object), deduped: true };
    }
    // M7: the same action running right now (a second confirm, or auto + click). The confirm path has already moved
    // its own row to 'executing' (so one row is ours); runAuto passes its row id so it is left out.
    let running = db.from('ai_tool_calls').select('id').eq('business_id', b).eq('tool_name', tool)
      .eq('status', 'executing').eq('arguments->>_idem', key).gte('created_at', since);
    if (opts.callId) running = running.neq('id', opts.callId);
    const { data: busy } = await running.limit(3).then((r: any) => r, () => ({ data: null }));
    if ((busy?.length ?? 0) > (opts.callId ? 0 : 1)) throw new ConflictException('This action is already running.');

    const result: any = await this.doBusiness(token, userId, b, tool, a, profile, { role: role as string, auto: !!opts.auto });
    const entityId = result?.id ?? result?.invoiceId ?? result?.project?.id ?? result?.task?.id ?? result?.userId ?? null;
    // C4/S2: a lead-triggered run (webhook) is the AI acting, not the owner who happens to be the RLS identity.
    const system = opts.actor === 'system';
    this.audit?.record({
      businessId: b, userId: system ? null : userId, action: `ai.action.${tool}`, entity: AGENT_ACTION_POLICY[tool].entity,
      entityId: typeof entityId === 'string' ? entityId : null,
      details: { tool, auto: !!opts.auto, autonomy: profile.autonomy, idem: key.slice(0, 16), actor: system ? 'ai' : opts.auto ? 'ai_auto' : 'user' },
    });
    return result;
  }

  /**
   * The auto path (ai_autonomy='auto'): no confirm click. Same prepare → role → autonomy → idempotency → audit,
   * recorded in ai_tool_calls like a confirmed proposal so the owner sees it in history.
   */
  async runAuto(token: string, userId: string, b: string, tool: string, raw: Record<string, unknown>, ar = false,
    ctx: { channelAuto?: boolean; actor?: 'user' | 'system' } = {}) {
    if (!this.isAgentAction(tool)) throw new BadRequestException(`Unknown action: ${tool}`);
    const db = this.supabase.forUser(token);
    const profile = await this.profileOf(db, b);
    const level = autonomyFor(tool, profile.autonomy, raw, profile.playbook, ctx);
    if (level === 'suggest') return { executed: false, autonomy: level };
    if (!isBusinessAction(tool)) {
      if (level !== 'auto') return { executed: false, autonomy: level };
      throw new BadRequestException('Only business-agent tools run automatically from here.');
    }
    const prepared: any = await this.prepare(token, b, tool, raw, ar);
    if (prepared.problems?.length) return { executed: false, autonomy: level, problems: prepared.problems, summary: prepared.summary };
    // R3: 'approve' must not drop the action silently: the owner gets a card to confirm + a notification.
    if (level === 'approve') return this.ownerCard(b, tool, prepared);
    const { data: call, error } = await db.from('ai_tool_calls').insert({
      business_id: b, user_id: userId, tool_name: tool, arguments: { ...prepared.arguments, _auto: true }, status: 'executing',
      expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    }).select('id').single();
    if (error) throw new BadRequestException('Could not record the action.');
    try {
      const result = await this.execute(token, userId, b, tool, prepared.arguments,
        { auto: true, channelAuto: ctx.channelAuto, callId: (call as any).id, actor: ctx.actor } as any);
      await db.from('ai_tool_calls').update({ status: 'executed', result: result as any, executed_at: new Date().toISOString() }).eq('id', (call as any).id);
      return { executed: true, autonomy: 'auto' as Autonomy, id: (call as any).id, summary: prepared.summary, result };
    } catch (err) {
      await db.from('ai_tool_calls').update({ status: 'failed', result: { error: (err instanceof Error ? err.message : String(err)).slice(0, 300) } }).eq('id', (call as any).id);
      throw err;
    }
  }

  /**
   * A pending proposal on the OWNER's account (service role, scoped to this business: a sales member or the webhook
   * cannot write a row for another user through RLS). One open card per same request — a lead repeating
   * "send me the link" does not stack cards. The owner's confirm (POST /ai/confirm/:id) runs it as the owner.
   */
  private async ownerCard(b: string, tool: BusinessAction, prepared: { arguments: Record<string, unknown>; summary?: string },
    title: { titleEn: string; titleAr: string } = { titleEn: 'The AI needs your OK', titleAr: 'الذكاء الاصطناعي يحتاج موافقتك' }) {
    const owner = this.notifications ? await this.notifications.ownerOf(b) : null;
    if (!owner) return { executed: false, autonomy: 'approve' as Autonomy, pending: false, summary: prepared.summary };
    const admin = this.supabase.admin();
    const key = String(prepared.arguments._idem ?? idemKey(b, tool, prepared.arguments));
    const { data: open } = await admin.from('ai_tool_calls').select('id').eq('business_id', b).eq('tool_name', tool)
      .eq('status', 'pending').eq('arguments->>_idem', key).gt('expires_at', new Date().toISOString()).limit(1)
      .then((r: any) => r, () => ({ data: null }));
    if (open?.length) return { executed: false, autonomy: 'approve' as Autonomy, pending: true, id: (open[0] as any).id, deduped: true, summary: prepared.summary };
    const summary = String(prepared.summary ?? tool).slice(0, 300);
    const { data: card, error } = await admin.from('ai_tool_calls').insert({
      business_id: b, user_id: owner, tool_name: tool,
      // `_summary`: the server-written card text, so /ai/history can show it without the notification.
      arguments: { ...prepared.arguments, _idem: key, _from: 'lead_chat', _summary: summary },
      status: 'pending', expires_at: new Date(Date.now() + 24 * 3_600_000).toISOString(),
    }).select('id').single();
    if (error) return { executed: false, autonomy: 'approve' as Autonomy, pending: false, summary: prepared.summary };
    await this.notifications!.sendToUser(owner, { titleEn: title.titleEn.slice(0, 120), titleAr: title.titleAr.slice(0, 120), bodyEn: summary, bodyAr: summary },
      { type: 'general', kind: 'ai_approval', severity: 'warn', toolCallId: (card as any).id, href: '/app/ai' }, b).catch(() => undefined);
    return { executed: false, autonomy: 'approve' as Autonomy, pending: true, id: (card as any).id, summary: prepared.summary };
  }

  /**
   * Owner decision 4 — who takes a chat from the AI, decided here (not by the model):
   * buying/price/discount → the deal's owner if they are sales/admin, else the least-busy sales member;
   * technical/onboarding → job title Onboarding, then Support; complaint/refund/legal → the owner;
   * anything else → least busy. The owner is always notified. Public so the webhook path (A5) can call it.
   */
  async routeHandoff(token: string, userId: string, b: string,
    h: { scenario: HandoffScenario; conversationId?: string | null; dealId?: string | null; customerId?: string | null; note?: string | null }) {
    const db = this.supabase.forUser(token);
    const owner = this.notifications ? await this.notifications.ownerOf(b) : null;
    let pickId: string | null = null;
    let reason = '';
    if (h.scenario === 'complaint') { pickId = owner; reason = 'complaint/refund/legal → owner'; }
    if (!pickId && h.scenario === 'buying' && h.dealId) {
      const { data: d } = await db.from('deals').select('owner_user_id').eq('business_id', b).eq('id', h.dealId).maybeSingle();
      const dealOwner = id((d as any)?.owner_user_id);
      if (dealOwner) {
        const r = await this.memberRole(db, b, dealOwner);
        if (r && ['sales', 'admin', 'owner'].includes(r)) { pickId = dealOwner; reason = 'owns the deal'; }
      }
    }
    if (!pickId) {
      // R5: technical → someone whose job title / department says Onboarding, then Support, and only then any staff
      // member — a title tier never falls through to "anyone" (SmartAssign reads a non-role string as a title).
      const wants: { role: string | null; jobTitle: string | null; titleOnly?: boolean }[] = h.scenario === 'buying' ? [{ role: 'sales', jobTitle: null }]
        : h.scenario === 'technical'
          ? [{ role: null, jobTitle: 'Onboarding', titleOnly: true }, { role: null, jobTitle: 'Support', titleOnly: true }, { role: 'staff', jobTitle: null }]
          : [{ role: null, jobTitle: null }];
      const smart = (() => { try { return this.moduleRef?.get(SmartAssignService, { strict: false }) ?? null; } catch { return null; } })();
      const members = smart ? [] : await this.workloadMembers(token, b);
      for (const [i, w] of wants.entries()) {
        const last = i === wants.length - 1;
        if (smart) {
          const s = await smart.suggest(db as any, b, w.titleOnly ? (w.jobTitle as string) : { role: w.role, jobTitle: w.jobTitle });
          if (s.pick && (!s.fallback || last)) { pickId = s.pick; reason = s.reason; break; }
        } else {
          const jt = (w.jobTitle ?? '').toLowerCase();
          const pool = w.titleOnly ? members.filter((m) => (m.jobTitle ?? '').toLowerCase().includes(jt)) : members;
          const p = pool.length ? pickAssignee(pool, w.titleOnly ? null : w.role, w.jobTitle) : null;
          if (p && (!p.fallback || last)) { pickId = p.userId; reason = p.reason; break; }
        }
      }
    }
    pickId = pickId ?? owner ?? userId;
    if (h.conversationId) {
      await this.social.updateConversation(token, b, h.conversationId, { assignedUserId: pickId, aiPaused: true } as any);
    }
    const href = h.conversationId ? '/app/social-inbox' : h.dealId ? '/app/crm-deals' : '/app/crm-leads';
    const body = `${h.scenario}${h.note ? ` — ${h.note}` : ''}`.slice(0, 400);
    if (this.notifications) {
      if (pickId !== owner) {
        await this.notifications.sendToUser(pickId, { titleEn: 'A chat needs you', titleAr: 'محادثة تحتاجك', bodyEn: body, bodyAr: body },
          { type: 'conversation_assigned', kind: 'ai_handoff', href }, b);
      }
      if (owner) {
        await this.notifications.sendToUser(owner, { titleEn: 'AI handed a chat to your team', titleAr: 'الذكاء الاصطناعي حوّل محادثة لفريقك', bodyEn: body, bodyAr: body },
          { type: 'general', kind: 'ai_handoff', severity: h.scenario === 'complaint' ? 'urgent' : 'info', href }, b);
      }
    }
    return { id: h.conversationId ?? null, assignedUserId: pickId, scenario: h.scenario, reason, ownerNotified: !!owner };
  }

  /**
   * G4 — the offer a ready lead pays for, priced ONLY from the business's own data: the playbook's offers, then the
   * active product/service with that name. The model's numbers are never used.
   */
  private async offerPrice(db: any, b: string, profile: { playbook: Record<string, unknown>; websiteUrl: string | null }, name: unknown) {
    const want = typeof name === 'string' ? name.split('+')[0].trim().toLowerCase().slice(0, 120) : '';
    if (!want) return null;
    const o = offersFor({ website_url: profile.websiteUrl }, profile.playbook).find((x) => x.name.toLowerCase() === want || x.key === want);
    if (o) return { name: o.name, price: o.price };
    const { data } = await db.from('products').select('name, unit_price').eq('business_id', b).eq('is_active', true)
      .ilike('name', want.replace(/[%_]/g, '')).limit(1).then((r: any) => r, () => ({ data: null }));
    const p = (data as any)?.[0];
    return p && Number(p.unit_price) > 0 ? { name: String(p.name), price: Number(p.unit_price) } : null;
  }

  /**
   * G4 — the invoice a payment link is for: the one named, else the deal's, else a DRAFT for the lead built from the
   * deal value or the recommended offer's own price, reusing the lead's open AI draft. send() then makes it 'sent'.
   */
  private async leadInvoice(token: string, userId: string, b: string, a: Record<string, any>,
    profile: { playbook: Record<string, unknown>; websiteUrl: string | null }): Promise<string> {
    const db = this.supabase.forUser(token);
    const given = id(a.invoice_id);
    if (given) return given;
    const dealId = id(a.deal_id);
    let deal: any = null;
    if (dealId) {
      const { data } = await db.from('deals').select('id, title, value, currency_code, customer_id, invoice_id, stage').eq('business_id', b).eq('id', dealId).maybeSingle();
      deal = data;
      if (!deal) throw new BadRequestException('The deal was not found.');
      if (deal.stage === 'lost') throw new BadRequestException('This deal was lost.');
      if (id(deal.invoice_id)) return deal.invoice_id as string;
    }
    const customerId = id(deal?.customer_id) ?? id(a.customer_id);
    if (!customerId) throw new BadRequestException('Say which lead, deal or invoice.');
    if (!this.invoices) throw new BadRequestException('Invoicing is not available right now.');
    const { data: open } = await db.from('invoices').select('id').eq('business_id', b).eq('customer_id', customerId).eq('status', 'draft')
      .ilike('notes', `%${AI_SALES_NOTE}%`).order('created_at', { ascending: false }).limit(1).then((r: any) => r, () => ({ data: null }));
    let invoiceId: string | null = id((open as any)?.[0]?.id);
    if (!invoiceId) {
      const offer = Number(deal?.value) > 0 ? { name: String(deal.title), price: Number(deal.value) } : await this.offerPrice(db, b, profile, a.offer);
      if (!offer) throw new BadRequestException('Set the deal value or a price for this offer before sending a payment link.');
      const inv: any = await this.invoices.create(token, userId, b, {
        customerId, status: 'draft', currency: deal?.currency_code ?? 'EGP', dueDate: addDays(businessToday(), 3),
        notes: `${AI_SALES_NOTE} ${offer.name}`.slice(0, 2000),
        items: vatInclusiveLines(offer.name, offer.price, await this.defaultVatRate(db, b)),
      } as any);
      invoiceId = inv.id as string;
    }
    if (deal) {
      const { data: linked } = await db.from('deals').update({ invoice_id: invoiceId }).eq('business_id', b).eq('id', deal.id).is('invoice_id', null).select('id');
      if (!linked?.length) {
        const { data: now } = await db.from('deals').select('invoice_id').eq('business_id', b).eq('id', deal.id).maybeSingle();
        const theirs = id((now as any)?.invoice_id);
        if (theirs && theirs !== invoiceId) {
          try { await this.invoices.void(token, userId, b, invoiceId); } catch { /* best effort */ }
          return theirs;
        }
      }
    }
    return invoiceId;
  }

  /**
   * G4 — PUBLIC, for the Meta webhook (no user session): the SERVER verdict says a lead of a non-Raqimo business is
   * ready to buy. Nothing is created or sent here; the owner gets ONE pending send_payment_link card + an
   * 'ai_approval' notice ("Ahmed is ready to pay 1,450 EGP — send the link?"). Their confirm (POST /ai/confirm/:id)
   * runs it as the owner: draft invoice (reused per lead) + the invoice's own pay page link. Every query is pinned
   * to `b` (the channel's business). Raqimo Teck closes with send_trial_link instead.
   */
  async queueLeadPayment(b: string, lead: { customerId: string; dealId?: string | null; conversationId?: string | null; recommendedOffer?: string | null },
    ctx: { channelAuto?: boolean } = {}) {
    const admin = this.supabase.admin();
    const customerId = id(lead.customerId);
    if (!customerId) return { queued: false, reason: 'no_lead' };
    const { data: prof } = await admin.from('business_profiles').select('ai_autonomy, sales_playbook, website_url').eq('business_id', b).maybeSingle()
      .then((r: any) => r, () => ({ data: null }));
    const profile = { autonomy: autonomyLevel((prof as any)?.ai_autonomy), playbook: ((prof as any)?.sales_playbook ?? {}) as Record<string, unknown>,
      websiteUrl: ((prof as any)?.website_url ?? null) as string | null };
    if (isRaqimoSeller({ website_url: profile.websiteUrl }, profile.playbook)) return { queued: false, reason: 'raqimo_seller_uses_trial_link' };
    const { data: c } = await admin.from('customers').select('id, name').eq('business_id', b).eq('id', customerId).maybeSingle();
    if (!c) return { queued: false, reason: 'lead_not_in_business' };
    let deal: any = null;
    if (id(lead.dealId)) {
      const { data } = await admin.from('deals').select('id, title, value, currency_code, invoice_id, stage').eq('business_id', b).eq('id', lead.dealId as string).maybeSingle();
      deal = data && data.stage !== 'lost' && data.stage !== 'won' ? data : null;
    }
    let amount: number | null = null;
    let currency = deal?.currency_code ?? 'EGP';
    if (id(deal?.invoice_id)) {
      const { data: inv } = await admin.from('invoices').select('balance_due, total, currency, status').eq('business_id', b).eq('id', deal.invoice_id).maybeSingle();
      if (inv && ['paid', 'void'].includes((inv as any).status)) return { queued: false, reason: `invoice_${(inv as any).status}` };
      amount = Number((inv as any)?.balance_due ?? (inv as any)?.total) || null;
      currency = (inv as any)?.currency ?? currency;
    } else if (Number(deal?.value) > 0) amount = Number(deal.value);
    else amount = (await this.offerPrice(admin, b, profile, lead.recommendedOffer))?.price ?? null;
    const offer = typeof lead.recommendedOffer === 'string' ? lead.recommendedOffer.replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 120) : null;
    const args = { customer_id: customerId, ...(deal ? { deal_id: deal.id } : {}), ...(id(lead.conversationId) ? { conversation_id: lead.conversationId } : {}),
      ...(offer ? { offer } : {}) };
    const autonomy = autonomyFor('send_payment_link', profile.autonomy, args, profile.playbook, ctx);
    const who = String((c as any).name ?? 'A lead').slice(0, 80);
    const money = amount ? `${amount.toLocaleString('en-US')} ${currency}` : null;
    const summary = money ? `${who} is ready to pay ${money}${offer ? ` (${offer})` : ''} — send the payment link?`
      : `${who} is ready to buy${offer ? ` ${offer}` : ''} — set the price and send the payment link?`;
    const card: any = await this.ownerCard(b, 'send_payment_link', { arguments: { ...args, _idem: idemKey(b, 'send_payment_link', args) }, summary },
      { titleEn: money ? `${who} is ready to pay ${money}` : `${who} is ready to buy`, titleAr: money ? `${who} جاهز يدفع ${money}` : `${who} جاهز يشتري` });
    this.audit?.record({ businessId: b, userId: null, action: 'ai.action.send_payment_link', entity: 'ai_tool_calls', entityId: card?.id ?? null,
      details: { actor: 'ai', path: 'lead_ready', autonomy, queued: !!card?.pending, deduped: !!card?.deduped, amount } });
    // auto (playbook opted in) still waits for a person on this path: there is no user session to create the invoice.
    return { queued: !!card?.pending, pending: !!card?.pending, id: card?.id ?? null, deduped: !!card?.deduped, autonomy, amount, currency, summary };
  }

  /** createPaymentLink's "card links can't be used right now" refusals (billing/payment-links.service.ts). */
  static cardLinkUnavailable(err: unknown): boolean {
    if (!(err instanceof ServiceUnavailableException)) return false;
    const r: any = err.getResponse();
    return ['payments_disabled', 'payment_links_test_only', 'payment_link_unverifiable', 'feature_unavailable'].includes(r?.error);
  }

  /** Invoice → payment link. Paymob test link when the payments service offers it, else the invoice's public pay page. */
  private async paymentLink(token: string, userId: string, b: string, invoiceId: string, opts: { card?: boolean } = {}) {
    if (!this.invoices) throw new BadRequestException('Payment links are not available right now.');
    const inv: any = await this.invoices.findOne(token, b, invoiceId);
    if (inv.status === 'paid') throw new BadRequestException('This invoice is already paid.');
    if (inv.status === 'void') throw new BadRequestException('This invoice is void.');
    const pay = this.payments as any;
    // G4: Raqimo's Paymob account collects Raqimo's own money only. Every other merchant's lead gets the invoice's
    // own pay page (card links stay off for them, as in M6) — never a link into Raqimo's merchant account.
    if (opts.card !== false && pay && typeof pay.createPaymentLink === 'function') {
      let r: any = null;
      try {
        r = await pay.createPaymentLink(token, userId, b, { invoiceId });
      } catch (err) {
        // M6: card links off / live key / Paymob gave no order id → the invoice's own pay page instead. The invoice
        // (and, in close_deal, the deal stage) is already saved, so failing here would leave a half-done close.
        if (!AgentActionsService.cardLinkUnavailable(err)) throw err;
      }
      if (r && r.testMode === false && process.env.AI_AGENT_LIVE_PAYMENT_LINKS !== 'true') r = null; // live card link: not from the AI
      if (r?.url) {
        return { url: r.url, testMode: r.testMode !== false, invoiceId, kind: 'paymob_test', invoiceNumber: inv.invoice_number, amount: inv.balance_due ?? inv.total, currency: inv.currency };
      }
    }
    let base = '';
    try { base = loadEnv().APP_PUBLIC_URL; } catch { base = process.env.APP_PUBLIC_URL ?? ''; }
    // send() only moves a draft to "sent" and returns the public link; it e-mails nobody.
    const r: any = await this.invoices.send(token, userId, b, invoiceId, base);
    return { url: r.url, testMode: false, invoiceId, kind: 'invoice_page', invoiceNumber: r.invoiceNumber, amount: r.balanceDue ?? r.total, currency: r.currency };
  }

  private async defaultVatRate(db: ReturnType<SupabaseService['forUser']>, b: string): Promise<number> {
    const { data } = await db.from('businesses').select('default_vat_rate').eq('id', b).maybeSingle();
    const r = Number((data as any)?.default_vat_rate);
    return (data as any)?.default_vat_rate != null && Number.isFinite(r) ? r : 14;
  }

  private async doBusiness(token: string, userId: string, b: string, tool: BusinessAction, a: Record<string, any>,
    profile: { autonomy: Autonomy; playbook: Record<string, unknown>; websiteUrl: string | null }, ctx: { role: string; auto: boolean }): Promise<unknown> {
    const db = this.supabase.forUser(token);
    switch (tool) {
      case 'create_service': {
        const name = need(str(a.name, 200), 'name');
        const price = num(a.price);
        if (!(price !== undefined && Number.isFinite(price) && price >= 0)) throw new BadRequestException('Missing or invalid price.');
        const { data: dup } = await db.from('products').select('*').eq('business_id', b).ilike('name', name.replace(/[%_]/g, '')).limit(1);
        if (dup?.length) return { ...(dup[0] as object), deduped: true };
        return this.service(ProductsService).create(token, b, {
          name, nameAr: str(a.name_ar, 200), unit: pick(a.unit, UNITS, 'service'),
          unitPrice: Math.round(price * 100) / 100, collection: str(a.collection, 80), isActive: true, trackStock: false,
        } as any);
      }
      case 'draft_social_post': {
        if (!this.meta) throw new BadRequestException('Posting is not available right now.');
        let mode = pick(a.mode, ['draft', 'schedule', 'publish'], 'draft') as string;
        if (profile.autonomy === 'suggest') mode = 'draft'; // suggest = the AI drafts; a person publishes
        const caption = need(str(a.message, 2200), 'message');
        const media = typeof a.image_url === 'string' && /^https:\/\//.test(a.image_url) ? a.image_url.slice(0, 1000) : null;
        const link = typeof a.link_url === 'string' && /^https?:\/\//.test(a.link_url) ? a.link_url.slice(0, 1000) : null;
        let channelIds = Array.isArray(a.channel_ids) ? (a.channel_ids as unknown[]).map(id).filter(Boolean) as string[] : [];
        if (!channelIds.length && mode !== 'draft') {
          const { data: chans } = await db.from('social_channels').select('id, platform').eq('business_id', b).eq('status', 'active');
          channelIds = (chans ?? []).filter((c: any) => c.platform === 'messenger' || (c.platform === 'instagram' && media)).map((c: any) => c.id).slice(0, 10);
          if (!channelIds.length) throw new BadRequestException('Connect a Facebook Page or Instagram account first.');
        }
        let scheduledAt: string | null = null;
        if (mode === 'schedule') {
          scheduledAt = when(a.scheduled_at);
          if (Date.parse(scheduledAt) <= Date.now()) throw new BadRequestException('Pick a future time to schedule it.');
        }
        // A5's createPost enforces owner/admin for publish/schedule and ai_autonomy for actor 'ai' (A9): the agent
        // never calls publishNow itself. A person who confirmed the card is the actor; an auto run is the AI.
        const out: any = await this.meta.createPost(token, b, { caption, mediaUrl: media, linkUrl: link, channelIds, scheduledAt, mode } as any,
          { role: ctx.role, actor: ctx.auto ? 'ai' : 'user' });
        return { ...out, created_by_ai: true }; // social_posts has no source column yet; web reads this flag
      }
      case 'send_payment_link': {
        const card = isRaqimoSeller({ website_url: profile.websiteUrl }, profile.playbook);
        const invoiceId = await this.leadInvoice(token, userId, b, a, profile);
        const link = await this.paymentLink(token, userId, b, invoiceId, { card });
        return { ...link, id: invoiceId, customerId: id(a.customer_id), dealId: id(a.deal_id) };
      }
      case 'close_deal': {
        const dealId = need(id(a.deal_id), 'deal');
        const deal: any = await this.crm.getDeal(token, b, dealId);
        if (deal.stage === 'lost') throw new BadRequestException('This deal was lost.');
        let invoiceId: string | null = id(deal.invoice_id);
        let invoice: any = null;
        if (!invoiceId) {
          if (!deal.customer_id) throw new BadRequestException('Link the deal to a customer before invoicing it.');
          if (!(Number(deal.value) > 0)) throw new BadRequestException('Set the deal value before invoicing it.');
          if (!this.invoices) throw new BadRequestException('Invoicing is not available right now.');
          // The deal stays open until it is paid (A1: paid = won); the invoice carries exactly the deal value, VAT included.
          invoice = await this.invoices.create(token, userId, b, {
            customerId: deal.customer_id, status: 'sent', currency: deal.currency_code, dueDate: addDays(businessToday(), 3),
            items: vatInclusiveLines(deal.title, Number(deal.value), await this.defaultVatRate(db, b)),
          } as any);
          invoiceId = invoice.id as string;
          // M7: link only if nobody linked one meanwhile (two confirms / auto + click at once).
          const { data: linked, error } = await db.from('deals').update({ invoice_id: invoiceId })
            .eq('business_id', b).eq('id', dealId).is('invoice_id', null).select('id');
          if (error) throw new BadRequestException('The invoice was created but could not be linked to the deal.');
          if (!linked?.length) {
            const mine = invoiceId;
            const { data: now } = await db.from('deals').select('invoice_id').eq('business_id', b).eq('id', dealId).maybeSingle();
            const theirs = id((now as any)?.invoice_id);
            try { await this.invoices.void(token, userId, b, mine); } catch { /* best effort: the deal keeps the invoice that won the race */ }
            if (!theirs) throw new ConflictException('The deal changed while closing it. Please try again.');
            invoiceId = theirs; invoice = null;
          }
        }
        let stage = deal.stage as string;
        if (a.mark_won === true && stage !== 'won') {
          // A1: paid = won. The model cannot declare a deal won; the invoice must really be paid.
          const inv: any = invoiceId && this.invoices ? await this.invoices.findOne(token, b, invoiceId) : null;
          if (inv?.status !== 'paid') throw new BadRequestException('A deal is marked won only when its invoice is paid.');
          await this.crm.moveDeal(token, b, dealId, { stage: 'won' } as any, userId); stage = 'won';
        }
        else if (['new', 'qualified'].includes(stage)) { await this.crm.moveDeal(token, b, dealId, { stage: 'proposal' } as any, userId); stage = 'proposal'; }
        const paymentLink = a.send_link === false ? null
          : await this.paymentLink(token, userId, b, invoiceId as string, { card: isRaqimoSeller({ website_url: profile.websiteUrl }, profile.playbook) });
        return { id: dealId, url: paymentLink?.url ?? null, testMode: paymentLink?.testMode ?? null, deal: { id: dealId, title: deal.title, stage }, invoiceId, invoice: invoice ? { id: invoice.id, number: invoice.invoice_number, total: invoice.total, currency: invoice.currency } : null, paymentLink };
      }
      case 'assign_task_smart': {
        const members = await this.workloadMembers(token, b);
        const chosen = a._pick && members.find((m) => m.userId === a._pick.userId) ? a._pick : pickAssignee(members, str(a.role, 40));
        const est = num(a.estimate_minutes);
        const task = await this.work.createTask(token, userId, b, {
          title: need(str(a.title, 300), 'title'), description: str(a.description, 4000), priority: pick(a.priority, ENUMS.priority, 'medium'),
          dueDate: date(a.due_date), projectId: id(a.project_id), assigneeUserId: chosen?.userId ?? userId,
          estimateMinutes: est !== undefined && Number.isInteger(est) && est >= 0 && est <= 100000 ? est : null,
        } as any);
        return { task, assignee: chosen ? { userId: chosen.userId, name: chosen.name, role: chosen.role, reason: chosen.reason } : null };
      }
      case 'invite_employee': {
        const email = str(a.email, 160)?.toLowerCase();
        const err = AgentActionsService.inviteProblem(email, a.role);
        if (err) throw new BadRequestException(err[0]);
        return this.service(TeamService).createEmployee(token, b, userId, {
          email: email as string, role: a.role, displayName: need(str(a.display_name, 120), 'name'), jobTitle: str(a.job_title, 80),
        } as any);
      }
      case 'notify_owner': {
        if (!this.notifications) throw new BadRequestException('Notifications are not available right now.');
        const owner = await this.notifications.ownerOf(b);
        if (!owner) throw new BadRequestException('This business has no owner to notify.');
        const title = need(str(a.title, 120), 'title');
        const body = str(a.body, 400) ?? '';
        const severity = pick(a.severity, ['info', 'warn', 'urgent'], 'info') as string;
        const href = AgentActionsService.appPath(a.href);
        await this.notifications.sendToUser(owner, { titleEn: title, titleAr: title, bodyEn: body, bodyAr: body },
          { type: 'general', kind: 'ai_attention', severity, ...(href ? { href } : {}) }, b);
        return { notified: true, severity, title };
      }
      case 'update_lead_qualification': {
        const customerId = need(id(a.customer_id), 'lead');
        const { data: prev } = await db.from('lead_qualifications').select('answers').eq('business_id', b).eq('customer_id', customerId).maybeSingle();
        const merged = cleanAnswers({ ...((prev as any)?.answers ?? {}), ...(a.answers && typeof a.answers === 'object' ? a.answers : {}) });
        const q = qualify(merged, { profile: { website_url: profile.websiteUrl }, playbook: profile.playbook, notFit: str(a.not_fit_reason, 300) });
        const row = {
          business_id: b, customer_id: customerId, ...(id(a.deal_id) ? { deal_id: id(a.deal_id) } : {}), answers: q.answers, fit: q.fit, fit_score: q.fitScore,
          stage: q.stage, next_action: q.nextAction, missing_questions: q.missing, recommended_offer: q.recommendedOffer, source: 'ai', updated_at: new Date().toISOString(),
        };
        const { data: saved, error } = await db.from('lead_qualifications').upsert(row, { onConflict: 'customer_id' }).select('*').single();
        if (error) throw new BadRequestException('Could not save the qualification.');
        await this.customers.update(token, b, customerId, { leadStatus: q.fit === 'fit' ? 'qualified' : q.fit === 'not_fit' ? 'unqualified' : 'contacted' } as any);
        let dealStage: string | null = null;
        const dealId = id(a.deal_id);
        if (dealId) {
          const { data: d } = await db.from('deals').select('stage').eq('business_id', b).eq('id', dealId).maybeSingle();
          const order = ['new', 'qualified', 'proposal', 'negotiation', 'won'];
          const cur = String((d as any)?.stage ?? '');
          const target = DEAL_STAGE_FOR[q.stage];
          const forward = target === 'lost' ? cur !== 'won' && cur !== 'lost' : order.indexOf(target) > order.indexOf(cur) && cur !== 'lost' && cur !== 'won';
          if (d && forward) {
            await this.crm.moveDeal(token, b, dealId, { stage: target, ...(target === 'lost' ? { lostReason: q.notFitReason ?? 'Not a fit' } : {}) } as any, userId);
            dealStage = target;
          }
        }
        return { ...(saved as object), recommendedOffer: q.recommendedOffer, dealStage };
      }
      case 'send_trial_link': {
        if (!isRaqimoSeller({ website_url: profile.websiteUrl }, profile.playbook)) throw new BadRequestException('Trial links are only for selling Raqimo plans.');
        const plan = pick(a.plan, PLAN_IDS, 'pro') as string;
        const origin = (() => { try { return new URL(String(profile.websiteUrl)).origin; } catch { return 'https://app.raqmio.com'; } })();
        const url = trialLink(origin, plan, a.social_setup === true);
        const customerId = id(a.customer_id);
        if (customerId) {
          try { await this.crm.createActivity(token, userId, b, { title: `Free trial link (${plan})`, kind: 'note', body: url, customerId, dealId: id(a.deal_id), logged: true } as any); }
          catch { /* history only; the link still goes out */ }
        }
        return { url, plan, trialDays: 7, socialSetup: a.social_setup === true, checkout: 'in_app' };
      }
      case 'request_discount_approval': {
        const kind = pick(a.kind, ['percent', 'amount', 'annual', 'other'], 'other') as string;
        const value = num(a.value);
        const requested = need(str(a.requested, 300), 'request');
        const pre = approvedDiscount(profile.playbook, kind, value);
        if (pre) return { approved: true, preapproved: pre, requested };
        if (!this.notifications) throw new BadRequestException('Notifications are not available right now.');
        const owner = await this.notifications.ownerOf(b);
        if (!owner) throw new BadRequestException('This business has no owner to ask.');
        // The approval card: a pending proposal for the OWNER (service role: a sales token cannot write it; only the
        // owner's own confirm can run it). Lasts 7 days, not 15 minutes.
        // K2: everything below that came from the chat is the CUSTOMER's words (untrusted): flattened, capped and
        // labelled so the owner's card never reads it as an instruction from the system.
        const flat = (v: string | undefined, n: number) => v ? v.replace(/[\u0000-\u001f\u007f<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n) : null;
        const ask = flat(requested, 300) as string;
        const cardArgs = { requested: ask, kind, value: value !== undefined && Number.isFinite(value) && Math.abs(value) <= 1_000_000 ? value : null,
          customer_id: id(a.customer_id), deal_id: id(a.deal_id), conversation_id: id(a.conversation_id),
          reason: flat(str(a.reason, 500), 500), requested_by: userId, request_source: 'customer', untrusted: ['requested', 'reason'] };
        const { data: card, error } = await this.supabase.admin().from('ai_tool_calls').insert({
          business_id: b, user_id: owner, tool_name: 'approve_discount', arguments: { ...cardArgs, _idem: idemKey(b, 'approve_discount', cardArgs) },
          status: 'pending', expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        }).select('id').single();
        if (error) throw new BadRequestException('Could not create the approval request.');
        await this.notifications.sendToUser(owner, {
          titleEn: 'Discount needs your approval', titleAr: 'خصم يحتاج موافقتك',
          bodyEn: `Customer asked: “${ask.slice(0, 200)}”`, bodyAr: `طلب العميل: «${ask.slice(0, 200)}»`,
        }, { type: 'general', kind: 'discount_approval', severity: 'warn', toolCallId: (card as any).id, href: '/app/crm-deals' }, b);
        return { approved: false, pending: true, approvalId: (card as any).id, requested: ask };
      }
      case 'approve_discount': {
        const requested = need(str(a.requested, 300), 'request');
        const dealId = id(a.deal_id);
        const customerId = id(a.customer_id);
        if (dealId || customerId) {
          await this.crm.createActivity(token, userId, b, { title: `Discount approved: ${requested}`.slice(0, 200), kind: 'note', body: str(a.reason, 2000), customerId, dealId, logged: true } as any);
        }
        const asker = id(a.requested_by);
        if (asker && asker !== userId && this.notifications) {
          await this.notifications.sendToUser(asker, { titleEn: 'Discount approved', titleAr: 'تمت الموافقة على الخصم', bodyEn: requested, bodyAr: requested },
            { type: 'general', kind: 'discount_approved', ...(dealId ? { href: '/app/crm-deals' } : {}) }, b);
        }
        return { approved: true, requested, dealId, customerId };
      }
      case 'hand_off_to_human':
        return this.routeHandoff(token, userId, b, {
          scenario: handoffScenario(a.scenario ?? a.reason), conversationId: id(a.conversation_id), dealId: id(a.deal_id),
          customerId: id(a.customer_id), note: str(a.note, 500),
        });
      case 'start_onboarding': {
        const dealId = need(id(a.deal_id), 'deal');
        const deal: any = await this.crm.getDeal(token, b, dealId);
        if (deal.stage === 'lost') throw new BadRequestException('This deal was lost.');
        const trigger: OnboardingTrigger = a.trigger === 'invoice_paid' ? 'invoice_paid' : 'deal_won';
        // R4: A6's deal-won / invoice-paid chain and this tool must not both build the checklist. Same marker both ways
        // (business_events on the deal): already there → nothing to do; written below → the chain skips.
        const kinds = trigger === 'deal_won' ? [EVENT.onboarding, onboardingMarker('deal_won')] : [onboardingMarker('invoice_paid')];
        const { data: marks } = await db.from('business_events').select('kind').eq('business_id', b).eq('entity_type', 'deals')
          .eq('entity_id', dealId).in('kind', kinds).limit(1).then((r: any) => r, () => ({ data: null }));
        if (marks?.length) return { id: null, project: null, created: 0, skipped: 0, tasks: [], alreadyDone: true };
        const { project }: any = await this.crm.dealToProject(token, b, dealId, { name: str(a.name, 200) });
        let items = await this.templateFor(db, b, trigger);
        const { data: q } = await db.from('lead_qualifications').select('answers').eq('business_id', b).eq('customer_id', deal.customer_id ?? '').maybeSingle()
          .then((r: any) => r, () => ({ data: null }));
        const ans: any = (q as any)?.answers ?? {};
        const social = ans.wants_social_setup === true || (Array.isArray(ans.channels) && ans.channels.length > 0) || /social|سوشيال/i.test(String(deal.title ?? ''));
        items = items.filter((i) => !i.only_if || !['social_setup', 'wants_social_setup'].includes(i.only_if) || social);
        const { data: existing } = await db.from('tasks').select('title').eq('business_id', b).eq('project_id', project.id);
        const have = new Set((existing ?? []).map((x: any) => String(x.title).trim().toLowerCase()));
        const members = await this.workloadMembers(token, b);
        const created: { id: string; title: string; assignee: string | null; role: string | null; reason: string | null }[] = [];
        let skipped = 0;
        for (const item of items) {
          if (have.has(item.title.trim().toLowerCase())) { skipped++; continue; }
          const who = pickAssignee(members, item.role ?? null, item.job_title ?? null);
          const task: any = await this.work.createTask(token, userId, b, {
            title: item.title, description: item.description, priority: pick(item.priority, ENUMS.priority, 'medium'),
            dueDate: addDays(businessToday(), item.due_days ?? 0), projectId: project.id, dealId, customerId: id(deal.customer_id),
            assigneeUserId: who?.userId ?? userId, estimateMinutes: item.estimate_minutes ?? null,
          } as any);
          const m = members.find((x) => x.userId === who?.userId);
          if (m) m.active = (Number(m.active) || 0) + 1; // spread the template across the team
          created.push({ id: task?.id, title: item.title, assignee: who?.name ?? null, role: item.role ?? null, reason: who?.reason ?? null });
        }
        // A6's chain checks onboardingMarker(trigger) (and the legacy kind for deal_won) before building its checklist.
        const { error: mErr } = await db.from('business_events').insert({
          business_id: b, entity_type: 'deals', entity_id: dealId, kind: onboardingMarker(trigger),
          actor_user_id: userId, data: { projectId: project.id, tasksCreated: created.length, source: 'ai', trigger },
        });
        if (mErr) AgentActionsService.log.warn(`onboarding marker not written: ${mErr.code ?? mErr.message}`);
        return { id: project.id, project: { id: project.id, name: project.name }, created: created.length, skipped, tasks: created };
      }
    }
  }
}

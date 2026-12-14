import { BadRequestException, Injectable } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { CustomersService } from '../customers/customers.service';
import { CrmService } from '../crm/crm.service';
import { WorkService } from '../work/work.service';
import { HrService } from '../hr/hr.service';
import { SocialService } from '../social/social.service';

/** Agent actions beyond money (CRM, follow-ups, tasks, HR, chats). Prepared as proposals; executed only on confirm. */
export const AGENT_ACTIONS = [
  'create_lead', 'update_lead_status', 'qualify_lead', 'create_deal', 'move_deal', 'schedule_follow_up',
  'log_activity', 'complete_follow_up', 'create_task', 'update_task_status', 'add_task_comment', 'decide_leave', 'reply_to_chat', 'assign_conversation',
  'start_project_from_deal',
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
};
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

@Injectable()
export class AgentActionsService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly customers: CustomersService,
    private readonly crm: CrmService,
    private readonly work: WorkService,
    private readonly hr: HrService,
    private readonly social: SocialService,
  ) {}

  isAgentAction(tool: string): tool is AgentAction { return (AGENT_ACTIONS as readonly string[]).includes(tool); }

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
        const p = raw.project_id ? await one('projects', raw.project_id, 'name', ['The project', 'المشروع']) : null;
        let who: string | null = null;
        if (raw.assignee_user_id) {
          const { data } = await db.from('business_members').select('display_name').eq('business_id', b)
            .eq('user_id', id(raw.assignee_user_id) ?? '00000000-0000-0000-0000-000000000000').maybeSingle();
          if (!data) problems.push(t('That person is not on your team.', 'هذا الشخص ليس ضمن فريقك.'));
          who = (data as any)?.display_name || t('a team member', 'عضو في الفريق');
        }
        return { arguments: args, problems, summary: t(
          `Task: ${raw.title ?? '?'}${p ? ` · ${p.name}` : ''}${who ? ` · for ${who}` : ''}${raw.due_date ? ` · due ${raw.due_date}` : ''}`,
          `مهمة: ${raw.title ?? '?'}${p ? ` · ${p.name}` : ''}${who ? ` · لـ ${who}` : ''}${raw.due_date ? ` · ${raw.due_date}` : ''}`) };
      }
      case 'update_task_status': {
        const task = await one('tasks', raw.task_id, 'title, status', ['The task', 'المهمة']);
        if (!pick(raw.status, ENUMS.taskStatus)) problems.push(t('Pick a valid status.', 'اختر حالة صحيحة.'));
        return { arguments: args, problems, summary: t(`Move “${task?.title ?? '?'}” to ${raw.status}`, `نقل «${task?.title ?? '?'}» إلى ${raw.status}`) };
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
    }
  }

  /** Runs the confirmed action through the same services (and RLS) a person uses. */
  async execute(token: string, userId: string, b: string, tool: AgentAction, a: Record<string, any>): Promise<unknown> {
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
        return this.crm.moveDeal(token, b, need(id(a.deal_id), 'record'), { stage: need(pick(a.stage, ENUMS.stage), 'stage'), lostReason: str(a.lost_reason, 300) } as any);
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
      default:
        throw new BadRequestException(`Unknown action: ${tool}`);
    }
  }
}

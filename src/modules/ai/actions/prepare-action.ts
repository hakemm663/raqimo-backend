import type { SupabaseService } from '../../../supabase/supabase.service';
import { businessToday } from '../../../common/time/business-date';
import { type BusinessAction } from '../agent-actions.business';
import { ENUMS, FREQ_LABEL, STAGE_LABEL, UUID_RE, date, id, lines, num, pick, sameBudget, str, type AgentAction } from './action-args';
import { resolveTaskPerson } from '../proposals/task-person';

type Db = ReturnType<SupabaseService['forUser']>;

/** Looks the referenced records up through RLS so the summary names real things and foreign ids fail early. */
export async function prepareAction(db: Db, b: string, tool: Exclude<AgentAction, BusinessAction>, raw: Record<string, unknown>, ar: boolean) {
  const t = (en: string, a: string) => (ar ? a : en);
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

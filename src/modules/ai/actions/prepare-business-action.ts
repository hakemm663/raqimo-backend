import type { SupabaseService } from '../../../supabase/supabase.service';
import { AGENT_ACTION_POLICY, autonomyFor, idemKey, pickAssignee, pricesIn, qualify, approvedDiscount, handoffScenario, isRaqimoSeller, PLAN_IDS, type BusinessAction, type WorkloadMember } from '../agent-actions.business';
import { id, num, pick, str } from './action-args';
import { appPath, inviteProblem, memberRoleByToken, offerPrice, profileOf, templateFor } from './business-lookups';

type Db = ReturnType<SupabaseService['forUser']>;

/** Looks the referenced records up through RLS so the card names real things; adds `_idem` and server-chosen values. */
export async function prepareBusinessAction(db: Db, token: string, b: string, tool: BusinessAction, raw: Record<string, unknown>, ar: boolean,
  workloadMembers: () => Promise<WorkloadMember[]>) {
  const t = (en: string, a: string) => (ar ? a : en);
  const problems: string[] = [];
  const args: Record<string, unknown> = { ...raw, _idem: idemKey(b, tool, raw) };
  const one = async (table: string, rid: unknown, cols: string, label: [string, string]) => {
    if (!id(rid)) { problems.push(t(`${label[0]} was not identified.`, `لم يتم تحديد ${label[1]}.`)); return null; }
    const { data } = await db.from(table).select(cols).eq('business_id', b).eq('id', rid as string).maybeSingle();
    if (!data) problems.push(t(`${label[0]} was not found.`, `لم يتم العثور على ${label[1]}.`));
    return data as any;
  };
  const profile = await profileOf(db, b);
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
      if (mode !== 'draft' && !['owner', 'admin'].includes((await memberRoleByToken(db, b, token)) ?? '')) {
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
          const price = Number(d.value) > 0 ? Number(d.value) : (await offerPrice(db, b, profile, raw.offer))?.price ?? null;
          if (!d.customer_id) problems.push(t('Link the deal to a customer first.', 'اربط الصفقة بعميل أولًا.'));
          if (!price) problems.push(t('Set the deal value first.', 'حدد قيمة الصفقة أولًا.'));
          draft = { amount: price, currency: d.currency_code ?? 'EGP', who: null };
        }
      } else if (raw.customer_id) {
        const c = await one('customers', raw.customer_id, 'name', ['The lead', 'العميل']);
        const price = (await offerPrice(db, b, profile, raw.offer))?.price ?? null;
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
      const who = pickAssignee(await workloadMembers(), str(raw.role, 40));
      if (!who) problems.push(t('Nobody on the team can take it.', 'لا يوجد أحد في الفريق لاستلامها.'));
      args._pick = who;
      return done(t(`Task: ${title ?? '?'}${p ? ` · ${p.name}` : ''} → ${who?.name ?? '?'} (${who?.reason ?? ''})${raw.due_date ? ` · due ${raw.due_date}` : ''}`,
        `مهمة: ${title ?? '?'}${p ? ` · ${p.name}` : ''} ← ${who?.name ?? '?'}${raw.due_date ? ` · ${raw.due_date}` : ''}`));
    }
    case 'invite_employee': {
      const email = str(raw.email, 160)?.toLowerCase();
      const err = inviteProblem(email, raw.role);
      if (err) problems.push(t(err[0], err[1]));
      if (!str(raw.display_name, 120)) problems.push(t('Give their name.', 'أدخل الاسم.'));
      return done(t(`Add ${str(raw.display_name, 120) ?? '?'} <${email ?? '?'}> as ${raw.role}`, `إضافة ${str(raw.display_name, 120) ?? '?'} <${email ?? '?'}> بدور ${raw.role}`));
    }
    case 'notify_owner': {
      if (!str(raw.title, 120)) problems.push(t('The note needs a title.', 'التنبيه يحتاج عنوانًا.'));
      if (raw.href !== undefined && !appPath(raw.href)) problems.push(t('Links must be inside Raqimo.', 'الروابط يجب أن تكون داخل رقيمو.'));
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
      const items = await templateFor(db, b, str(raw.trigger, 20) ?? 'deal_won');
      return done(t(`Start “${str(raw.name, 200) ?? d?.title ?? '?'}”: project + ${items.length} onboarding tasks, each to the right role`,
        `بدء «${str(raw.name, 200) ?? d?.title ?? '?'}»: مشروع + ${items.length} مهام بدء العمل لكل دور`));
    }
  }
}

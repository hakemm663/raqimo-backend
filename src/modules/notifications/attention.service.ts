import { Injectable } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseService } from '../../supabase/supabase.service';
import { dbError } from '../../common/db/db-error';
import { businessToday } from '../../common/time/business-date';

export type Severity = 'info' | 'warn' | 'urgent';
export interface AttentionItem {
  id: string;
  kind: string;
  severity: Severity;
  count: number;
  title: string; titleAr: string;
  body: string; bodyAr: string;
  /** The money behind the card, when there is any: clients show it in their own number style. */
  amount?: number; currency?: string;
  /** App section to open (same keys as notification data.route) + optional filter. */
  route: string;
  params?: Record<string, string>;
  createdAt: string;
}

const DAY = 86_400_000;
const SEVERITY_RANK: Record<Severity, number> = { urgent: 0, warn: 1, info: 2 };
/** "1 task", "3 tasks". */
const some = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const names = (rows: any[] | null | undefined, key = 'title') =>
  [...new Set((rows ?? []).map((r) => String(r[key] ?? '').trim()).filter(Boolean))].slice(0, 3).join(', ');

/**
 * "Needs attention" for the owner: what is overdue, stuck or waiting on a
 * decision right now. Computed live (no extra table) under the caller's JWT,
 * so RLS limits it to what that manager may see. Every check is independent:
 * one failing query (e.g. a table not yet migrated) drops only that card.
 */
@Injectable()
export class AttentionService {
  constructor(private readonly supabase: SupabaseService) {}

  async list(token: string, businessId: string): Promise<AttentionItem[]> {
    const db = this.supabase.forUser(token);
    const checks = [
      this.tasksOverdue, this.tasksBlocked, this.tasksUnassigned, this.onboardingGaps, this.invoicesOverdue,
      this.dealsToBill, this.dealsStale, this.followupsOverdue, this.leavePending, this.leadsWaiting, this.ordersToPrepare, this.stockLow,
    ];
    const results = await Promise.allSettled(checks.map((c) => c.call(this, db, businessId)));
    const items = results.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []));
    return items.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.count - a.count);
  }

  private async rows(q: any): Promise<{ data: any[]; count: number }> {
    const { data, error, count } = await q;
    if (error) throw dbError(error);
    return { data: data ?? [], count: count ?? (data ?? []).length };
  }

  private async tasksOverdue(db: SupabaseClient, b: string): Promise<AttentionItem | null> {
    const today = businessToday();
    const { data, count } = await this.rows(db.from('tasks').select('title, due_date', { count: 'exact' }).eq('business_id', b)
      .not('status', 'in', '(done,cancelled)').lt('due_date', today).order('due_date', { ascending: true }).limit(3));
    if (!count) return null;
    const oldest = data[0]?.due_date ?? today;
    const late = Math.round((Date.parse(today) - Date.parse(oldest)) / DAY);
    return {
      id: 'tasks_overdue', kind: 'tasks_overdue', severity: late >= 3 ? 'urgent' : 'warn', count,
      title: some(count, 'overdue task'), titleAr: `${count} مهمة متأخرة`,
      body: `${names(data)}${count > 3 ? '…' : ''}. Oldest is ${some(late, 'day')} late.`,
      bodyAr: `${names(data)}${count > 3 ? '…' : ''}. أقدمها متأخرة ${late} يوم.`,
      route: 'tasks', params: { due: 'overdue' }, createdAt: `${oldest}T00:00:00.000Z`,
    };
  }

  private async tasksBlocked(db: SupabaseClient, b: string): Promise<AttentionItem | null> {
    const { data, count } = await this.rows(db.from('tasks').select('title, updated_at', { count: 'exact' }).eq('business_id', b)
      .eq('status', 'blocked').order('updated_at', { ascending: true }).limit(3));
    if (!count) return null;
    return {
      id: 'tasks_blocked', kind: 'tasks_blocked', severity: 'warn', count,
      title: some(count, 'blocked task'), titleAr: `${count} مهمة متوقفة`,
      body: `Waiting on something: ${names(data)}.`, bodyAr: `بانتظار شيء ما: ${names(data)}.`,
      route: 'tasks', params: { status: 'blocked' }, createdAt: data[0]?.updated_at ?? new Date().toISOString(),
    };
  }

  private async tasksUnassigned(db: SupabaseClient, b: string): Promise<AttentionItem | null> {
    const { data, count } = await this.rows(db.from('tasks').select('title, created_at', { count: 'exact' }).eq('business_id', b)
      .not('status', 'in', '(done,cancelled)').is('assignee_user_id', null).order('created_at', { ascending: true }).limit(3));
    if (!count) return null;
    return {
      id: 'tasks_unassigned', kind: 'tasks_unassigned', severity: 'info', count,
      title: `${some(count, 'task')} with nobody on them`, titleAr: `${count} مهمة بدون مسؤول`,
      body: `Assign them (or let Raqimo pick): ${names(data)}.`, bodyAr: `عيّن مسؤولًا (أو دع رقيمو يختار): ${names(data)}.`,
      route: 'tasks', params: { assignee: 'none' }, createdAt: data[0]?.created_at ?? new Date().toISOString(),
    };
  }

  /** Onboarding runs (automation) where some steps fell back to the owner: no team member had the role. */
  private async onboardingGaps(db: SupabaseClient, b: string): Promise<AttentionItem | null> {
    const { data } = await this.rows(db.from('business_events').select('entity_id, data, created_at').eq('business_id', b)
      .like('kind', 'automation.onboarding%').gte('created_at', new Date(Date.now() - 14 * DAY).toISOString())
      .order('created_at', { ascending: false }).limit(20));
    const gaps = data.filter((e) => Number(e.data?.fallbacks ?? 0) > 0);
    if (!gaps.length) return null;
    const n = gaps.reduce((a, e) => a + Number(e.data.fallbacks), 0);
    return {
      id: 'onboarding_unassigned', kind: 'onboarding_unassigned', severity: 'warn', count: n,
      title: `${some(n, 'onboarding step')} landed on you`, titleAr: `${n} خطوة تنفيذ أُسندت إليك`,
      body: 'Nobody on the team has the role these steps need. Add the role or job title to a team member, or reassign.',
      bodyAr: 'لا يوجد موظف بالدور المطلوب لهذه الخطوات. أضف الدور أو المسمى الوظيفي لأحد الموظفين أو أعد الإسناد.',
      route: 'projects', params: { projectId: String(gaps[0].data?.projectId ?? '') }, createdAt: gaps[0].created_at,
    };
  }

  private async invoicesOverdue(db: SupabaseClient, b: string): Promise<AttentionItem | null> {
    const { data, count } = await this.rows(db.from('invoices').select('invoice_number, total, amount_paid, currency, due_date', { count: 'exact' })
      .eq('business_id', b).eq('status', 'overdue').order('due_date', { ascending: true }).limit(1000));
    if (!count) return null;
    const cur = data[0]?.currency ?? 'EGP';
    // One currency per figure: pounds and dollars are never added together.
    const owed = data.filter((i) => (i.currency ?? 'EGP') === cur).reduce((a, i) => a + Math.max(Number(i.total ?? 0) - Number(i.amount_paid ?? 0), 0), 0);
    return {
      id: 'invoices_overdue', kind: 'invoices_overdue', severity: 'urgent', count,
      title: some(count, 'overdue invoice'), titleAr: `${count} فاتورة متأخرة`,
      body: `${owed.toFixed(2)} ${cur} still unpaid. A reminder usually helps.`,
      bodyAr: `${owed.toFixed(2)} ${cur} لم تُدفع بعد. التذكير غالبًا يساعد.`,
      amount: owed, currency: cur,
      route: 'invoices', params: { status: 'overdue' }, createdAt: data[0]?.due_date ? `${data[0].due_date}T00:00:00.000Z` : new Date().toISOString(),
    };
  }

  /** Money on the table: won deals with no invoice, and ready-to-buy deals waiting for a payment link. */
  private async dealsToBill(db: SupabaseClient, b: string): Promise<AttentionItem | null> {
    const { data, count } = await this.rows(db.from('deals').select('title, stage, value, currency_code, updated_at', { count: 'exact' })
      .eq('business_id', b).is('invoice_id', null).in('stage', ['won', 'proposal', 'negotiation']).gt('value', 0)
      .order('updated_at', { ascending: true }).limit(50));
    const won = data.filter((d) => d.stage === 'won');
    if (!count) return null;
    const shown = won.length ? won : data; // the title, the count and the money must describe the same deals
    const cur = shown[0]?.currency_code ?? 'EGP';
    const total = shown.filter((d) => (d.currency_code ?? 'EGP') === cur).reduce((a, d) => a + Number(d.value ?? 0), 0);
    return {
      id: 'deals_to_bill', kind: 'deals_to_bill', severity: won.length ? 'urgent' : 'warn', count: won.length || count,
      title: won.length ? `${some(won.length, 'won deal')} not invoiced` : `${some(count, 'deal')} ready for a payment link`,
      titleAr: won.length ? `${won.length} صفقة مكسوبة بدون فاتورة` : `${count} صفقة جاهزة لرابط الدفع`,
      body: `${total.toFixed(2)} ${cur} waiting: ${names(shown)}.`, bodyAr: `${total.toFixed(2)} ${cur} بالانتظار: ${names(shown)}.`,
      amount: total, currency: cur,
      route: 'crm', params: { view: 'deals' }, createdAt: data[0]?.updated_at ?? new Date().toISOString(),
    };
  }

  private async dealsStale(db: SupabaseClient, b: string): Promise<AttentionItem | null> {
    const { data, count } = await this.rows(db.from('deals').select('title, updated_at', { count: 'exact' }).eq('business_id', b)
      .in('stage', ['new', 'qualified', 'proposal', 'negotiation']).lt('updated_at', new Date(Date.now() - 14 * DAY).toISOString())
      .order('updated_at', { ascending: true }).limit(3));
    if (!count) return null;
    return {
      id: 'deals_stale', kind: 'deals_stale', severity: 'info', count,
      title: `${some(count, 'deal')} untouched for 2 weeks`, titleAr: `${count} صفقة بدون تحديث منذ أسبوعين`,
      body: `Follow up or close them: ${names(data)}.`, bodyAr: `تابعها أو أغلقها: ${names(data)}.`,
      route: 'crm', params: { view: 'deals', status: 'open' }, createdAt: data[0]?.updated_at ?? new Date().toISOString(),
    };
  }

  private async followupsOverdue(db: SupabaseClient, b: string): Promise<AttentionItem | null> {
    const { data, count } = await this.rows(db.from('activities').select('title, due_at', { count: 'exact' }).eq('business_id', b)
      .is('done_at', null).lt('due_at', new Date().toISOString()).order('due_at', { ascending: true }).limit(3));
    if (!count) return null;
    return {
      id: 'followups_overdue', kind: 'followups_overdue', severity: 'warn', count,
      title: `${some(count, 'follow-up')} overdue`, titleAr: `${count} متابعة متأخرة`,
      body: `Customers waiting to hear back: ${names(data)}.`, bodyAr: `عملاء ينتظرون ردك: ${names(data)}.`,
      route: 'followups', params: { state: 'overdue' }, createdAt: data[0]?.due_at ?? new Date().toISOString(),
    };
  }

  private async leavePending(db: SupabaseClient, b: string): Promise<AttentionItem | null> {
    const { data, count } = await this.rows(db.from('leave_requests').select('start_date, created_at', { count: 'exact' }).eq('business_id', b)
      .eq('status', 'pending').order('created_at', { ascending: true }).limit(1));
    if (!count) return null;
    return {
      id: 'leave_pending', kind: 'leave_pending', severity: 'info', count,
      title: `${some(count, 'leave request')} to decide`, titleAr: `${count} طلب إجازة بانتظار قرارك`,
      body: `The earliest starts ${data[0]?.start_date ?? 'soon'}.`, bodyAr: `أقربها يبدأ ${data[0]?.start_date ?? 'قريبًا'}.`,
      route: 'attendance', params: { tab: 'leave' }, createdAt: data[0]?.created_at ?? new Date().toISOString(),
    };
  }

  /** New leads nobody has contacted for two days (same rule as crm_overview's `uncontacted`). */
  private async leadsWaiting(db: SupabaseClient, b: string): Promise<AttentionItem | null> {
    const { data, count } = await this.rows(db.from('customers').select('name, created_at', { count: 'exact' }).eq('business_id', b)
      .eq('lifecycle_stage', 'lead').eq('lead_status', 'new').is('last_contacted_at', null)
      .lt('created_at', new Date(Date.now() - 2 * DAY).toISOString()).order('created_at', { ascending: true }).limit(3));
    if (!count) return null;
    return {
      id: 'leads_waiting', kind: 'leads_waiting', severity: 'warn', count,
      title: `${some(count, 'new lead')} waiting for a first call`, titleAr: `${count} عميل محتمل بانتظار أول تواصل`,
      body: `Waiting over 2 days: ${names(data, 'name')}.`, bodyAr: `منذ أكثر من يومين: ${names(data, 'name')}.`,
      route: 'leads', params: { status: 'new' }, createdAt: data[0]?.created_at ?? new Date().toISOString(),
    };
  }

  private async ordersToPrepare(db: SupabaseClient, b: string): Promise<AttentionItem | null> {
    const { data, count } = await this.rows(db.from('orders').select('order_number, created_at', { count: 'exact' }).eq('business_id', b)
      .in('status', ['confirmed', 'fulfilling', 'ready']).order('created_at', { ascending: true }).limit(3));
    if (!count) return null;
    const waited = Math.floor((Date.now() - Date.parse(data[0]?.created_at ?? '')) / DAY);
    return {
      id: 'orders_to_prepare', kind: 'orders_to_prepare', severity: waited >= 2 ? 'urgent' : 'warn', count,
      title: `${some(count, 'order')} to prepare`, titleAr: `${count} طلب بانتظار التجهيز`,
      body: `Oldest first: ${names(data, 'order_number')}.`, bodyAr: `الأقدم أولًا: ${names(data, 'order_number')}.`,
      route: 'orders', params: { status: 'open' }, createdAt: data[0]?.created_at ?? new Date().toISOString(),
    };
  }

  private async stockLow(db: SupabaseClient, b: string): Promise<AttentionItem | null> {
    const { data } = await this.rows(db.from('products').select('name, stock_qty, low_stock_threshold, updated_at').eq('business_id', b)
      .eq('track_stock', true).eq('is_active', true).limit(1000));
    const low = data.filter((p) => Number(p.stock_qty) <= Number(p.low_stock_threshold ?? 5)).sort((x, y) => Number(x.stock_qty) - Number(y.stock_qty));
    if (!low.length) return null;
    const out = low.filter((p) => Number(p.stock_qty) <= 0).length;
    return {
      id: 'stock_low', kind: 'stock_low', severity: 'warn', count: low.length,
      title: out ? `${some(out, 'product')} out of stock` : `${some(low.length, 'product')} running low`,
      titleAr: out ? `${out} منتج نفد من المخزون` : `${low.length} منتج أوشك على النفاد`,
      body: `Restock: ${names(low, 'name')}.`, bodyAr: `أعد الطلب: ${names(low, 'name')}.`,
      route: 'products', params: { stock: 'low' }, createdAt: low[0].updated_at ?? new Date().toISOString(),
    };
  }
}

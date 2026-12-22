import { Injectable } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseService } from '../../supabase/supabase.service';
import { dbError } from '../../common/db/db-error';

export interface HistoryItem {
  id: string;
  /** e.g. deal.stage_changed, task.created, automation.onboarding */
  type: string;
  title: string; titleAr: string;
  actor: string | null;
  /** 'automation' when Raqimo did it with nobody signed in. */
  actorKind: 'user' | 'automation';
  route: string | null;
  entityId: string | null;
  createdAt: string;
}

const ENTITY: Record<string, { table: string; label: string; field: string; route: string; en: string; ar: string }> = {
  deals: { table: 'deals', label: 'title', field: 'title', route: 'crm', en: 'Deal', ar: 'صفقة' },
  tasks: { table: 'tasks', label: 'title', field: 'title', route: 'tasks', en: 'Task', ar: 'مهمة' },
  projects: { table: 'projects', label: 'name', field: 'name', route: 'projects', en: 'Project', ar: 'مشروع' },
  orders: { table: 'orders', label: 'order_number', field: 'order_number', route: 'orders', en: 'Order', ar: 'طلب' },
  deliveries: { table: 'deliveries', label: 'recipient_name', field: 'recipient_name', route: 'deliveries', en: 'Delivery', ar: 'توصيلة' },
  customers: { table: 'customers', label: 'name', field: 'name', route: 'crm', en: 'Lead', ar: 'عميل محتمل' },
};
const STATUS_AR: Record<string, string> = {
  new: 'جديدة', qualified: 'مؤهلة', proposal: 'عرض سعر', negotiation: 'تفاوض', won: 'مكسوبة', lost: 'خاسرة',
  todo: 'للتنفيذ', in_progress: 'قيد التنفيذ', review: 'مراجعة', blocked: 'متوقفة', done: 'منجزة', cancelled: 'ملغاة',
  delivered: 'تم التوصيل', failed: 'فشل',
};
const human = (s: string) => s.replace(/_/g, ' ');
const SINGULAR: Record<string, string> = { deals: 'deal', tasks: 'task', projects: 'project', orders: 'order', deliveries: 'delivery', customers: 'customer' };
/** 'deal.stage_changed', 'task.created', or the automation's own kind as-is. */
export const eventType = (entityType: string, kind: string) => (kind.startsWith('automation.') ? kind : `${SINGULAR[entityType] ?? entityType}.${kind}`);

/** Describe one business_events row for people (EN/AR). Exported for tests. */
export function describe(e: { entity_type: string; kind: string; data: any }, name: string | null): { en: string; ar: string } {
  const ent = ENTITY[e.entity_type];
  const what = ent ? `${ent.en}${name ? ` "${name}"` : ''}` : human(e.entity_type);
  const whatAr = ent ? `${ent.ar}${name ? ` «${name}»` : ''}` : human(e.entity_type);
  const d = e.data ?? {};
  switch (e.kind) {
    case 'created': return { en: `${what} created`, ar: `تم إنشاء ${whatAr}` };
    case 'stage_changed':
    case 'status_changed': {
      const to = String(d.to ?? '');
      return { en: `${what} moved to ${human(to)}`, ar: `${whatAr} انتقلت إلى ${STATUS_AR[to] ?? human(to)}` };
    }
    case 'automation.onboarding':
    case 'automation.onboarding:deal_won':
      return {
        en: `Raqimo started onboarding${name ? ` for "${name}"` : ''}: ${d.projectCreated ? 'project created, ' : ''}${Number(d.tasksCreated ?? 0)} task(s) assigned`,
        ar: `بدأ رقيمو التنفيذ${name ? ` لـ «${name}»` : ''}: ${d.projectCreated ? 'تم إنشاء المشروع، ' : ''}${Number(d.tasksCreated ?? 0)} مهمة موزعة`,
      };
    case 'automation.onboarding:invoice_paid':
      return {
        en: `Payment confirmed${name ? ` for "${name}"` : ''}: Raqimo added ${Number(d.tasksCreated ?? 0)} next-step task(s)`,
        ar: `تأكد الدفع${name ? ` لـ «${name}»` : ''}: أضاف رقيمو ${Number(d.tasksCreated ?? 0)} مهمة للخطوات التالية`,
      };
    case 'automation.lead_qualified':
      return {
        en: `Raqimo qualified ${name ?? 'a lead'} as a fit and ${d.action === 'created' ? 'opened a deal' : `moved the deal to ${human(String(d.stage ?? ''))}`}`,
        ar: `صنّف رقيمو ${name ?? 'عميلًا محتملًا'} كعميل مناسب و${d.action === 'created' ? 'فتح صفقة' : 'نقل الصفقة'}`,
      };
    case 'paymob.transaction':
      return { en: `Payment provider update${d.success === false ? ' (failed)' : ''}`, ar: `تحديث من بوابة الدفع${d.success === false ? ' (فشل)' : ''}` };
    default: return { en: `${what}: ${human(e.kind)}`, ar: `${whatAr}: ${human(e.kind)}` };
  }
}

/**
 * Owner's history: what happened in the business, newest first, from
 * business_events (status changes written by triggers + the automation's own
 * markers). Read under the caller's JWT — RLS decides what they may see.
 */
@Injectable()
export class HistoryService {
  constructor(private readonly supabase: SupabaseService) {}

  async list(token: string, businessId: string, limit = 30): Promise<HistoryItem[]> {
    const db = this.supabase.forUser(token);
    const n = Math.min(Math.max(Math.trunc(limit) || 30, 1), 100);
    const { data, error } = await db.from('business_events').select('id, entity_type, entity_id, kind, actor_user_id, data, created_at')
      .eq('business_id', businessId).neq('entity_type', 'webhook').order('created_at', { ascending: false }).limit(n);
    if (error) throw dbError(error);
    const rows = (data ?? []) as any[];
    const [labels, actors] = await Promise.all([this.labels(db, businessId, rows), this.actors(db, businessId, rows)]);
    return rows.map((e) => {
      const ent = ENTITY[e.entity_type];
      // Automation markers on a deal point the owner at the project it started.
      const onboarding = String(e.kind).startsWith('automation.onboarding');
      const route = onboarding ? 'projects' : ent?.route ?? null;
      const entityId = onboarding ? (e.data?.projectId ?? e.entity_id) : e.entity_id;
      const t = describe(e, e.entity_id ? labels.get(`${e.entity_type}:${e.entity_id}`) ?? null : null);
      return {
        id: String(e.id), type: eventType(e.entity_type, e.kind),
        title: t.en, titleAr: t.ar,
        actor: e.actor_user_id ? actors.get(e.actor_user_id) ?? null : null,
        actorKind: e.actor_user_id ? 'user' : 'automation',
        route, entityId: entityId ?? null, createdAt: e.created_at,
      };
    });
  }

  private async labels(db: SupabaseClient, b: string, rows: any[]) {
    const out = new Map<string, string>();
    const byType = new Map<string, Set<string>>();
    for (const r of rows) {
      if (!r.entity_id || !ENTITY[r.entity_type]) continue;
      if (!byType.has(r.entity_type)) byType.set(r.entity_type, new Set());
      byType.get(r.entity_type)!.add(r.entity_id);
    }
    await Promise.all([...byType.entries()].map(async ([type, ids]) => {
      const ent = ENTITY[type];
      const { data } = await db.from(ent.table).select(`id, ${ent.field}`).eq('business_id', b).in('id', [...ids]);
      for (const x of (data ?? []) as any[]) if (x[ent.field]) out.set(`${type}:${x.id}`, String(x[ent.field]).slice(0, 80));
    }));
    return out;
  }

  private async actors(db: SupabaseClient, b: string, rows: any[]) {
    const ids = [...new Set(rows.map((r) => r.actor_user_id).filter(Boolean))];
    const out = new Map<string, string>();
    if (!ids.length) return out;
    const { data } = await db.from('business_members').select('user_id, display_name').eq('business_id', b).in('user_id', ids);
    for (const m of (data ?? []) as any[]) if (m.display_name) out.set(m.user_id, m.display_name);
    return out;
  }
}

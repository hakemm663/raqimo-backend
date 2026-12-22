import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseService } from '../../supabase/supabase.service';
import { AuditService } from '../../common/audit/audit.service';
import { dbError, DbError } from '../../common/db/db-error';
import { seedTemplatesFor, TemplateItem } from './task-templates.defaults';
import { isRaqimoSeller } from '../ai/agent-actions.business';
import { CreateTaskTemplateDto, ListTaskTemplatesDto, MEMBER_ROLES, TemplateItemDto, TemplateTrigger, UpdateTaskTemplateDto } from './task-templates.dto';

const TABLE = 'task_templates';
const SELECT = 'id, business_id, name, trigger, business_type, items, active, created_at, updated_at';

export interface TaskTemplate {
  id: string; business_id: string; name: string; trigger: TemplateTrigger; business_type: string | null;
  items: TemplateItem[]; active: boolean; created_at?: string; updated_at?: string;
}

/** The table ships in A4's migration; until it is applied the API says so instead of failing with a raw 500. */
export const isMissingTable = (e: DbError | null | undefined) =>
  !!e && (e.code === '42P01' || e.code === 'PGRST205' || /does not exist|schema cache/i.test(e.message ?? ''));
const unavailable = () => new ServiceUnavailableException('Task templates are not available yet. Please try again later.');

/** camelCase DTO items → the jsonb shape stored (and read by the automation). */
export function toItems(items: TemplateItemDto[]): TemplateItem[] {
  return items.map((x) => ({
    title: x.title.trim(),
    role: x.role ?? null,
    job_title: x.jobTitle?.trim() || null,
    condition: x.condition ?? null,
    due_days: x.dueDays,
    priority: x.priority ?? 'medium',
    description: x.description?.trim() || null,
    estimate_minutes: x.estimateMinutes ?? null,
  }));
}

/** Items from the database, defensively cleaned (it is jsonb: never trust its shape). */
export function cleanItems(raw: unknown): TemplateItem[] {
  if (!Array.isArray(raw)) return [];
  const out: TemplateItem[] = [];
  for (const r of raw.slice(0, 30)) {
    const title = typeof r?.title === 'string' ? r.title.trim().slice(0, 200) : '';
    if (!title) continue;
    const d = Number(r?.due_days ?? r?.dueDays ?? 0);
    const est = Number(r?.estimate_minutes ?? r?.estimateMinutes);
    const rawRole = typeof r?.role === 'string' ? r.role.trim().toLowerCase() : '';
    const isRole = (MEMBER_ROLES as readonly string[]).includes(rawRole);
    const jt = typeof (r?.job_title ?? r?.jobTitle) === 'string' ? String(r.job_title ?? r.jobTitle).trim().slice(0, 80) : '';
    out.push({
      title,
      role: isRole ? rawRole : null,
      // A free-text "role" (older rows, hand-written JSON) is really a job title hint.
      job_title: jt || (!isRole && rawRole ? String(r.role).trim().slice(0, 80) : null),
      condition: typeof r?.condition === 'string' && /^[a-z0-9_]{1,60}$/.test(r.condition) ? r.condition : null,
      due_days: Number.isInteger(d) && d >= 0 && d <= 365 ? d : 0,
      priority: ['none', 'low', 'medium', 'high', 'urgent'].includes(r?.priority) ? r.priority : 'medium',
      description: typeof r?.description === 'string' ? r.description.slice(0, 2000) : null,
      estimate_minutes: Number.isInteger(est) && est >= 0 && est <= 100000 ? est : null,
    });
  }
  return out;
}

/**
 * Onboarding checklists (task_templates). CRUD runs through the caller's JWT
 * (RLS: members read, owner/admin write). `activeFor` is the automation's
 * read and takes whichever client the caller is allowed to use.
 */
@Injectable()
export class TaskTemplatesService {
  constructor(private readonly supabase: SupabaseService, private readonly audit: AuditService) {}

  private db(token: string) { return this.supabase.forUser(token); }
  private fail(e: DbError): never { if (isMissingTable(e)) throw unavailable(); throw dbError(e); }

  async list(token: string, b: string, q: ListTaskTemplatesDto = {}) {
    let x = this.db(token).from(TABLE).select(SELECT).eq('business_id', b).order('created_at', { ascending: true }).limit(100);
    if (q.trigger) x = x.eq('trigger', q.trigger);
    const { data, error } = await x;
    if (error) this.fail(error);
    return { data: data ?? [] };
  }

  async get(token: string, b: string, id: string) {
    const { data, error } = await this.db(token).from(TABLE).select(SELECT).eq('business_id', b).eq('id', id).maybeSingle();
    if (error) this.fail(error);
    if (!data) throw new NotFoundException('Template not found.');
    return data;
  }

  async create(token: string, userId: string, b: string, dto: CreateTaskTemplateDto) {
    const { data, error } = await this.db(token).from(TABLE).insert({
      business_id: b, name: dto.name.trim(), trigger: dto.trigger ?? 'deal_won', active: dto.active ?? true, items: toItems(dto.items),
    }).select(SELECT).single();
    if (error) this.fail(error);
    this.audit.record({ businessId: b, userId, action: 'task_template.create', entity: TABLE, entityId: data.id, details: { name: data.name, trigger: data.trigger, items: dto.items.length } });
    return data;
  }

  async update(token: string, userId: string, b: string, id: string, dto: UpdateTaskTemplateDto) {
    const patch: Record<string, unknown> = {};
    if (dto.name !== undefined) patch.name = dto.name.trim();
    if (dto.trigger !== undefined) patch.trigger = dto.trigger;
    if (dto.active !== undefined) patch.active = dto.active;
    if (dto.items !== undefined) patch.items = toItems(dto.items);
    if (!Object.keys(patch).length) return this.get(token, b, id);
    patch.updated_at = new Date().toISOString();
    const { data, error } = await this.db(token).from(TABLE).update(patch).eq('business_id', b).eq('id', id).select(SELECT).maybeSingle();
    if (error) this.fail(error);
    if (!data) throw new NotFoundException('Template not found.');
    this.audit.record({ businessId: b, userId, action: 'task_template.update', entity: TABLE, entityId: id, details: { fields: Object.keys(patch) } });
    return data;
  }

  async remove(token: string, userId: string, b: string, id: string) {
    const { data, error } = await this.db(token).from(TABLE).delete().eq('business_id', b).eq('id', id).select('id');
    if (error) this.fail(error);
    if (!data?.length) throw new NotFoundException('Template not found.');
    this.audit.record({ businessId: b, userId, action: 'task_template.delete', entity: TABLE, entityId: id });
    return { id, deleted: true };
  }

  /** Add this business type's default checklists that are not there yet (matched by name). Idempotent. */
  async seedDefaults(token: string, userId: string, b: string) {
    const db = this.db(token);
    const { data: biz, error: bErr } = await db.from('businesses').select('business_type').eq('id', b).maybeSingle();
    if (bErr) throw dbError(bErr);
    const type = (biz as any)?.business_type ?? null;
    // A business that sells Raqimo itself gets A1's "Raqimo onboarding" checklist (Q8). Same rule as the sales tools.
    const { data: profile } = await db.from('business_profiles').select('website_url, sales_playbook').eq('business_id', b).maybeSingle();
    const { preset, templates } = seedTemplatesFor(type, isRaqimoSeller(profile as any, (profile as any)?.sales_playbook));
    const { data: existing, error } = await db.from(TABLE).select('name').eq('business_id', b);
    if (error) this.fail(error);
    const have = new Set((existing ?? []).map((r: any) => String(r.name).toLowerCase()));
    const rows = templates
      .filter((t) => !have.has(t.name.toLowerCase()))
      .map((t) => ({ business_id: b, name: t.name, trigger: t.trigger, business_type: type, items: t.items, active: true }));
    let created: any[] = [];
    if (rows.length) {
      const { data, error: iErr } = await db.from(TABLE).insert(rows).select(SELECT);
      if (iErr && iErr.code !== '23505') this.fail(iErr);
      created = data ?? [];
      this.audit.record({ businessId: b, userId, action: 'task_template.seed_defaults', entity: TABLE, details: { businessType: type, preset, created: created.length } });
    }
    return { businessType: type, preset, created: created.length, data: created };
  }

  /**
   * Active templates for the given triggers. `db` is the caller's client (the
   * automation passes the service role, always with an explicit business filter).
   * Returns null when the table does not exist yet, so the chain can skip cleanly.
   */
  async activeFor(db: SupabaseClient, b: string, triggers: TemplateTrigger[]): Promise<TaskTemplate[] | null> {
    const { data, error } = await db.from(TABLE).select(SELECT).eq('business_id', b).eq('active', true).in('trigger', triggers)
      .order('created_at', { ascending: true }).limit(10);
    if (error) {
      if (isMissingTable(error)) return null;
      throw dbError(error);
    }
    return (data ?? []).map((t: any) => ({ ...t, items: cleanItems(t.items) }));
  }
}

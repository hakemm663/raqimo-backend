import { Injectable, NotFoundException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseService } from '../../supabase/supabase.service';
import { AuditService } from '../../common/audit/audit.service';
import { dbError } from '../../common/db/db-error';
import { businessToday } from '../../common/time/business-date';

/** Member roles a template / tool may ask for by name (cashier counts as staff, as in has_business_role). */
const MEMBER_ROLES = ['owner', 'admin', 'accountant', 'viewer', 'sales', 'courier', 'staff', 'cashier'];
const ANY = new Set(['', 'any', 'anyone', 'team', 'member']);

export interface Candidate {
  userId: string; name: string; role: string; jobTitle: string | null;
  openTasks: number; overdue: number; onLeave: boolean; score: number;
}
export interface Suggestion {
  role: string | null;
  pick: string | null;
  /** True when nobody matched the role (or all matches are on leave) and the owner got it. */
  fallback: boolean;
  reason: string;
  candidates: Candidate[];
}
export interface Want { role?: string | null; jobTitle?: string | null }
export interface SuggestOptions {
  /** Tasks already handed out in this batch, so a checklist spreads instead of piling on one person. */
  extraLoad?: Map<string, number>;
  exclude?: string[];
}

/** Does this member do `role`? Member role by name, or a job title / department containing it. */
export function matchesRole(role: string, m: { role: string; jobTitle: string | null; department: string | null }): boolean {
  const r = role.toLowerCase().trim();
  if (ANY.has(r)) return m.role !== 'owner' && m.role !== 'viewer';
  if (MEMBER_ROLES.includes(r)) return m.role === r || (r === 'staff' && m.role === 'cashier');
  const hay = [m.jobTitle, m.department].filter(Boolean).map((s) => s!.toLowerCase());
  return hay.some((h) => h.includes(r) || (h.length >= 3 && r.includes(h)));
}

/** Free-text job title / department match only (for a template item's job_title hint). */
export function titleMatches(title: string, m: { jobTitle: string | null; department: string | null }): boolean {
  const r = title.toLowerCase().trim();
  if (!r) return false;
  const hay = [m.jobTitle, m.department].filter(Boolean).map((s) => s!.toLowerCase());
  return hay.some((h) => h.includes(r) || (h.length >= 3 && r.includes(h)));
}

/**
 * Smart assignment: who should do this? Matches the role (member role or job
 * title), drops people on approved leave today, and picks the lightest load
 * (open tasks + 2 × overdue + what this batch already gave them). Nobody fits →
 * the owner, flagged as a fallback so it shows in "needs attention".
 *
 * Read-only on its own. `db` is the caller's client: the HTTP route uses the
 * manager's JWT (RLS), the automation uses the service role with an explicit
 * business filter on every query.
 */
@Injectable()
export class SmartAssignService {
  constructor(private readonly supabase: SupabaseService, private readonly audit: AuditService) {}

  /**
   * `want` is a member role / job title string (route, AI tool) or a template
   * item's { role, jobTitle }. Order: job title match → role match → owner.
   */
  async suggest(db: SupabaseClient, businessId: string, want?: string | Want | null, opts: SuggestOptions = {}): Promise<Suggestion> {
    const w: Want = typeof want === 'string' || want == null ? { role: want ?? null } : want;
    const role = (w.role ?? '').trim();
    const jobTitle = (w.jobTitle ?? '').trim();
    const today = businessToday();
    const [members, employees, open, leave, biz] = await Promise.all([
      db.from('business_members').select('user_id, role, display_name, job_title').eq('business_id', businessId),
      db.from('employees').select('user_id, full_name, job_title, department, status').eq('business_id', businessId).not('user_id', 'is', null),
      db.from('tasks').select('assignee_user_id, due_date').eq('business_id', businessId)
        .not('status', 'in', '(done,cancelled)').not('assignee_user_id', 'is', null).limit(5000),
      db.from('leave_requests').select('user_id').eq('business_id', businessId).eq('status', 'approved')
        .lte('start_date', today).gte('end_date', today),
      db.from('businesses').select('owner_id').eq('id', businessId).maybeSingle(),
    ]);
    if (members.error) throw dbError(members.error);
    // Employees / leave may be hidden from some roles by RLS: treat as "no extra info", never fail.
    const emp = new Map<string, any>((employees.data ?? []).map((e: any) => [e.user_id, e]));
    const onLeave = new Set((leave.data ?? []).map((l: any) => l.user_id));
    const load = new Map<string, { open: number; overdue: number }>();
    for (const t of (open.data ?? []) as any[]) {
      const l = load.get(t.assignee_user_id) ?? { open: 0, overdue: 0 };
      l.open += 1; if (t.due_date && t.due_date < today) l.overdue += 1;
      load.set(t.assignee_user_id, l);
    }
    const ownerId: string | null = (biz.data as any)?.owner_id ?? null;
    const exclude = new Set(opts.exclude ?? []);

    const people: Array<Candidate & { shape: { role: string; jobTitle: string | null; department: string | null } }> = [];
    for (const m of (members.data ?? []) as any[]) {
      const e = emp.get(m.user_id);
      if (e?.status === 'archived' || exclude.has(m.user_id)) continue;
      const shape = { role: String(m.role), jobTitle: m.job_title ?? e?.job_title ?? null, department: e?.department ?? null };
      const l = load.get(m.user_id) ?? { open: 0, overdue: 0 };
      people.push({
        userId: m.user_id, name: (m.display_name || e?.full_name || '').trim(), role: shape.role, jobTitle: shape.jobTitle,
        openTasks: l.open, overdue: l.overdue, onLeave: onLeave.has(m.user_id),
        score: l.open + 2 * l.overdue + (opts.extraLoad?.get(m.user_id) ?? 0), shape,
      });
    }
    const rank = (xs: typeof people) => [...xs].sort((a, b) => Number(a.onLeave) - Number(b.onLeave) || a.score - b.score
      || a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId));
    // Job title is a free-text hint: never let it match a member role by name ("staff" job title ≠ staff role tier).
    const byTitle = jobTitle ? rank(people.filter((p) => titleMatches(jobTitle, p.shape))) : [];
    const byRole = rank(people.filter((p) => matchesRole(role, p.shape)));
    const tiers: Array<[typeof people, string]> = [];
    if (byTitle.length) tiers.push([byTitle, jobTitle]);
    tiers.push([byRole, role]);
    const strip = (xs: typeof people): Candidate[] => xs.map(({ shape: _s, ...c }) => c);
    const seen = new Set<string>();
    const candidates = strip([...byTitle, ...byRole].filter((p) => (seen.has(p.userId) ? false : (seen.add(p.userId), true))));
    const label = jobTitle || role || null;

    for (const [tier, what] of tiers) {
      const best = tier.find((c) => !c.onLeave);
      if (best) {
        return { role: label, pick: best.userId, fallback: false, candidates,
          reason: `${best.name || 'Team member'} ${what ? `(${what}) ` : ''}has the lightest load: ${best.openTasks} open, ${best.overdue} overdue.` };
      }
    }
    const pick = ownerId && !exclude.has(ownerId) ? ownerId : null;
    return { role: label, pick, fallback: true, candidates,
      reason: candidates.length ? `Everyone who does "${label}" is on leave today, so the owner gets it.`
        : `Nobody on the team does "${label || 'this'}" yet, so the owner gets it. Add the role or job title to a team member.` };
  }

  /** Manager action (route / AI tool): suggest under the caller's JWT and assign under it (RLS decides). */
  async assignTask(token: string, userId: string, businessId: string, taskId: string, role?: string | null, excludeUserId?: string) {
    const db = this.supabase.forUser(token);
    const { data: task, error } = await db.from('tasks').select('id, title, assignee_user_id').eq('business_id', businessId).eq('id', taskId).maybeSingle();
    if (error) throw dbError(error);
    if (!task) throw new NotFoundException('Task not found.');
    const s = await this.suggest(db, businessId, role, { exclude: excludeUserId ? [excludeUserId] : [] });
    if (!s.pick) return { task, assigneeUserId: null, reason: s.reason, fallback: true, candidates: s.candidates };
    const { data: updated, error: uErr } = await db.from('tasks').update({ assignee_user_id: s.pick })
      .eq('business_id', businessId).eq('id', taskId).select('*').maybeSingle();
    if (uErr) throw dbError(uErr);
    if (!updated) throw new NotFoundException('Task not found.');
    this.audit.record({ businessId, userId, action: 'task.assign_smart', entity: 'tasks', entityId: taskId,
      details: { role: s.role, assignee: s.pick, fallback: s.fallback, from: task.assignee_user_id ?? null } });
    return { task: updated, assigneeUserId: s.pick, reason: s.reason, fallback: s.fallback, candidates: s.candidates };
  }
}

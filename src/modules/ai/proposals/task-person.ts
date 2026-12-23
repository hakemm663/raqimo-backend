import type { SupabaseService } from '../../../supabase/supabase.service';

type Db = ReturnType<SupabaseService['forUser']>;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clean = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase().replace(/\s+/g, ' ') : '');

export interface TaskPerson {
  /** Who gets the task in Raqimo; undefined = the person who confirms. */
  userId?: string;
  /** Shown on the card. */
  label?: string;
  /** Set when the person works here but has no login: the task names them instead. */
  nameInTitle?: string;
  problem?: [string, string];
}

/**
 * Who a task is for. A model may send a real user id, a name, a job title, or an
 * id it made up. Only a team member's id is trusted; a name or job is looked up
 * among the employees, and someone without a login is written on the task.
 */
export async function resolveTaskPerson(db: Db, businessId: string, rawId: unknown, rawName: unknown): Promise<TaskPerson> {
  if (typeof rawId === 'string' && UUID_RE.test(rawId)) {
    const { data } = await db.from('business_members').select('display_name').eq('business_id', businessId).eq('user_id', rawId).maybeSingle();
    if (data) return { userId: rawId, label: (data as any).display_name || undefined };
  }
  const idIsAName = typeof rawId === 'string' && !UUID_RE.test(rawId) && !/^[0-9a-f-]{16,}$/i.test(rawId);
  const asked = clean(rawName) || (idIsAName ? clean(rawId) : '');
  if (!asked) return {};

  const { data } = await db.from('employees').select('full_name, job_title, user_id, status').eq('business_id', businessId).limit(500);
  const staff = ((data ?? []) as { full_name: string; job_title: string | null; user_id: string | null; status: string | null }[])
    .filter((e) => e.status !== 'archived');
  const exact = staff.filter((e) => clean(e.full_name) === asked || clean(e.job_title) === asked);
  const found = exact.length ? exact : staff.filter((e) => clean(e.full_name).includes(asked) || clean(e.job_title).includes(asked));

  if (!found.length) return { problem: [`I could not find “${asked}” in your team.`, `لم أجد «${asked}» ضمن فريقك.`] };
  if (found.length > 1) {
    const names = found.slice(0, 5).map((e) => e.full_name).join(', ');
    return { problem: [`More than one person fits “${asked}”: ${names}. Say who.`, `أكثر من شخص يطابق «${asked}»: ${names}. حدد من تقصد.`] };
  }
  const one = found[0];
  return one.user_id ? { userId: one.user_id, label: one.full_name } : { label: one.full_name, nameInTitle: one.full_name };
}

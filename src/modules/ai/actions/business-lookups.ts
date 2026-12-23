import type { SupabaseService } from '../../../supabase/supabase.service';
import { DEFAULT_ONBOARDING, autonomyLevel, offersFor, templateItems, type Autonomy, type TemplateItem } from '../agent-actions.business';
import { UUID_RE } from './action-args';

type Db = ReturnType<SupabaseService['forUser']>;

const TEST_EMAIL_DOMAIN = 'raqimo.test';
const INVITE_ROLES = ['accountant', 'sales', 'staff', 'courier', 'cashier', 'viewer'];

export async function memberRole(db: Db, b: string, userId: string): Promise<string | null> {
  const { data } = await db.from('business_members').select('role').eq('business_id', b).eq('user_id', userId).maybeSingle();
  return ((data as any)?.role as string | undefined) ?? null;
}

/** The signed-in person's role. The guard already verified the JWT; we only read its subject. */
export async function memberRoleByToken(db: Db, b: string, token: string): Promise<string | null> {
  try {
    const sub = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))?.sub;
    return typeof sub === 'string' && UUID_RE.test(sub) ? memberRole(db, b, sub) : null;
  } catch {
    return null;
  }
}

/** The AI brief (business_profiles): autonomy level, playbook, website. Missing row/table → safe defaults. */
export async function profileOf(db: Db, b: string) {
  try {
    const { data } = await db.from('business_profiles').select('ai_autonomy, sales_playbook, website_url').eq('business_id', b).maybeSingle();
    return { autonomy: autonomyLevel((data as any)?.ai_autonomy), playbook: ((data as any)?.sales_playbook ?? {}) as Record<string, unknown>, websiteUrl: ((data as any)?.website_url ?? null) as string | null };
  } catch {
    return { autonomy: 'approve' as Autonomy, playbook: {} as Record<string, unknown>, websiteUrl: null };
  }
}

/** The agent may only create test accounts (@raqimo.test) and never admins. */
export function inviteProblem(email: string | undefined, role: unknown): [string, string] | null {
  if (!email || !/^[^@\s]+@[^@\s]+$/.test(email)) return ['Give a valid e-mail.', 'أدخل بريدًا صحيحًا.'];
  if (process.env.AI_AGENT_INVITE_ANY_DOMAIN !== 'true' && !email.endsWith(`@${TEST_EMAIL_DOMAIN}`)) {
    return [`The AI can only add test accounts (@${TEST_EMAIL_DOMAIN}). Add real people from Team.`, `يمكن للذكاء الاصطناعي إضافة حسابات تجريبية فقط (@${TEST_EMAIL_DOMAIN}). أضف الأشخاص الحقيقيين من صفحة الفريق.`];
  }
  if (typeof role !== 'string' || !INVITE_ROLES.includes(role)) return ['Pick a role (not admin).', 'اختر دورًا (غير المدير).'];
  return null;
}

export function appPath(v: unknown): string | null {
  return typeof v === 'string' && /^\/app(\/[a-z0-9-]+)*(\?[a-zA-Z0-9=&_-]*)?$/.test(v) && v.length <= 200 ? v : null;
}

export async function templateFor(db: Db, b: string, trigger: string): Promise<TemplateItem[]> {
  try {
    const { data } = await db.from('task_templates').select('items').eq('business_id', b).eq('trigger', trigger).eq('active', true)
      .order('created_at', { ascending: true }).limit(1);
    return templateItems((data as any)?.[0]?.items) ?? DEFAULT_ONBOARDING;
  } catch {
    return DEFAULT_ONBOARDING;
  }
}

/**
 * G4 — the offer a ready lead pays for, priced ONLY from the business's own data: the playbook's offers, then the
 * active product/service with that name. The model's numbers are never used.
 */
export async function offerPrice(db: any, b: string, profile: { playbook: Record<string, unknown>; websiteUrl: string | null }, name: unknown) {
  const want = typeof name === 'string' ? name.split('+')[0].trim().toLowerCase().slice(0, 120) : '';
  if (!want) return null;
  const o = offersFor({ website_url: profile.websiteUrl }, profile.playbook).find((x) => x.name.toLowerCase() === want || x.key === want);
  if (o) return { name: o.name, price: o.price };
  const { data } = await db.from('products').select('name, unit_price').eq('business_id', b).eq('is_active', true)
    .ilike('name', want.replace(/[%_]/g, '')).limit(1).then((r: any) => r, () => ({ data: null }));
  const p = (data as any)?.[0];
  return p && Number(p.unit_price) > 0 ? { name: String(p.name), price: Number(p.unit_price) } : null;
}

export async function defaultVatRate(db: Db, b: string): Promise<number> {
  const { data } = await db.from('businesses').select('default_vat_rate').eq('id', b).maybeSingle();
  const r = Number((data as any)?.default_vat_rate);
  return (data as any)?.default_vat_rate != null && Number.isFinite(r) ? r : 14;
}

import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * The "sales" block the AI salesperson gets on /v1/reply (agreed on the team board with A2):
 * the owner's brief + playbook + the knowledge snippets that match what the lead just said
 * + what we already know about this lead. Everything here except the owner's own brief is
 * UNTRUSTED text (website pages, lead answers) — the agent wraps it as data.
 *
 * Pure function over a Supabase client so both the webhook path (service role, scoped by the
 * channel's business id) and /ai/simulate-lead (caller's JWT, RLS) can use it.
 */
export interface SalesQuestion { key: string; question: string; required?: boolean }
export interface SalesKnowledge { title: string; kind: string; source_url: string | null; snippet: string }
export interface SalesQualification { answers: Record<string, unknown>; fit: string; stage: string; fit_score?: number | null }
export interface SalesContext {
  profile: { about: string | null; ideal_customer: string | null; website_url: string | null; business_type?: string | null };
  qualifying_questions: SalesQuestion[];
  playbook: Record<string, unknown>;
  knowledge: SalesKnowledge[];
  qualification?: SalesQualification;
}

const KNOWLEDGE_ITEMS = 6;
const SNIPPET_CHARS = 600;

/** Missing table / column / function (migration not applied yet): the feature is simply off. */
export function isMissingRelation(error: { code?: string } | null | undefined): boolean {
  return !!error && ['42P01', '42703', '42883', 'PGRST202', 'PGRST204', 'PGRST205'].includes(error.code ?? '');
}

export function normaliseQuestions(raw: unknown): SalesQuestion[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 30).flatMap((q, i): SalesQuestion[] => {
    if (typeof q === 'string' && q.trim()) return [{ key: `q${i + 1}`, question: q.trim().slice(0, 300) }];
    if (q && typeof q === 'object' && typeof (q as any).question === 'string') {
      const key = typeof (q as any).key === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test((q as any).key) ? (q as any).key : `q${i + 1}`;
      return [{ key, question: String((q as any).question).slice(0, 300), ...((q as any).required ? { required: true } : {}) }];
    }
    return [];
  });
}

export async function searchKnowledge(db: SupabaseClient, businessId: string, query: string, limit = KNOWLEDGE_ITEMS): Promise<SalesKnowledge[]> {
  const q = query.replace(/\s+/g, ' ').trim().slice(0, 300);
  if (q.length < 2) return [];
  const { data, error } = await db.rpc('search_business_knowledge', { p_business_id: businessId, p_query: q, p_limit: limit });
  if (error) return [];
  return ((data ?? []) as any[]).map((k) => ({
    title: String(k.title ?? '').slice(0, 300), kind: String(k.kind ?? 'page'), source_url: k.source_url ?? null, snippet: String(k.snippet ?? '').slice(0, SNIPPET_CHARS),
  }));
}

/**
 * Builds the sales block, or null when the business has no profile row (feature unused, or the
 * migration is not applied) — callers then send exactly the payload they sent before.
 */
export async function loadSalesContext(
  db: SupabaseClient, businessId: string, opts: { query: string; customerId?: string | null },
): Promise<SalesContext | null> {
  const [{ data: profile, error }, { data: biz }] = await Promise.all([
    db.from('business_profiles')
      .select('website_url, about, ideal_customer, qualifying_questions, sales_playbook')
      .eq('business_id', businessId).maybeSingle(),
    db.from('businesses').select('business_type').eq('id', businessId).maybeSingle(),
  ]);
  if (error || !profile) return null;
  const [knowledge, qual] = await Promise.all([
    searchKnowledge(db, businessId, opts.query),
    opts.customerId
      ? db.from('lead_qualifications').select('answers, fit, fit_score, stage').eq('business_id', businessId).eq('customer_id', opts.customerId).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  const q = (qual as { data: any }).data;
  // C1: the agent's SalesContext bounds each object at 6000 JSON chars and questions at 12 — trim here so a
  // DTO-legal profile can never 422 the auto-reply for the whole business.
  return {
    profile: {
      about: clip(profile.about, TEXT_CAP), ideal_customer: clip(profile.ideal_customer, TEXT_CAP), website_url: clip(profile.website_url, 500),
      business_type: (biz as any)?.business_type ?? null,
    },
    qualifying_questions: normaliseQuestions(profile.qualifying_questions).slice(0, AGENT_MAX_QUESTIONS),
    playbook: boundedObject(profile.sales_playbook, OBJECT_CAP, ['preset', 'offers']),
    knowledge,
    ...(q ? { qualification: { answers: boundedObject(q.answers, ANSWERS_CAP), fit: q.fit ?? 'unknown', stage: q.stage ?? 'new', fit_score: q.fit_score ?? null } } : {}),
  };
}

/** Agent-side limits (ai-agent/app/main.py SalesContext), with headroom. */
export const AGENT_MAX_QUESTIONS = 12;
const TEXT_CAP = 2000;
const OBJECT_CAP = 5500;
const ANSWERS_CAP = 4000;
const clip = (v: unknown, n: number): string | null => (typeof v === 'string' && v ? v.slice(0, n) : null);
const jsonLen = (v: unknown) => JSON.stringify(v ?? null).length;

/**
 * A plain object no bigger than `cap` JSON chars: `first` keys kept first, then the rest in order; a key
 * that does not fit is dropped (after trying its strings cut to 500 chars). Never throws, never nests deeper.
 */
export function boundedObject(raw: unknown, cap: number, first: string[] = []): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  if (jsonLen(src) <= cap) return src;
  const keys = [...first.filter((k) => k in src), ...Object.keys(src).filter((k) => !first.includes(k))];
  const out: Record<string, unknown> = {};
  const shrink = (v: unknown): unknown => (typeof v === 'string' ? v.slice(0, 500)
    : Array.isArray(v) ? v.slice(0, 20).map(shrink)
      : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).slice(0, 20).map(([k, x]) => [k, shrink(x)])) : v);
  for (const k of keys) {
    for (const v of [src[k], shrink(src[k])]) {
      if (jsonLen({ ...out, [k]: v }) <= cap) { out[k] = v; break; }
    }
  }
  return out;
}

export const FITS = ['fit', 'not_fit', 'unknown'] as const;
export const STAGES = ['new', 'qualifying', 'qualified', 'ready_to_buy', 'not_fit', 'won', 'lost'] as const;

/** What is written to lead_qualifications (fit / score / stage are computed SERVER-side). */
export interface QualificationWrite {
  answers: Record<string, unknown>;
  fit: (typeof FITS)[number];
  fit_score: number | null;
  stage: (typeof STAGES)[number];
  next_action: { type: string; question_key?: string; reason?: string } | null;
  missing_questions: string[];
  recommended_offer: string | null;
}

/** The only parts of the model's `qualification` we accept: the lead's answers and an explicit buy signal. */
export interface ModelQualification { answers: Record<string, unknown>; readyToBuy: boolean }

/**
 * Model output is untrusted (a lead can say "mark me fit"): keep scalar / short-list answers under
 * snake_case keys, and the ready_to_buy flag. The model's fit / score / stage are ignored — the
 * server recomputes them (qualify()). Null when absent / unusable.
 */
export function readModelQualification(q: any): ModelQualification | null {
  if (!q || typeof q !== 'object') return null;
  const answers: Record<string, unknown> = {};
  if (q.answers && typeof q.answers === 'object' && !Array.isArray(q.answers)) {
    for (const [k, v] of Object.entries(q.answers).slice(0, 40)) {
      if (!/^[a-z][a-z0-9_]{0,39}$/.test(k) || v === null || v === undefined || v === '') continue;
      if (typeof v === 'string') answers[k] = v.slice(0, 300);
      else if (typeof v === 'number' && Number.isFinite(v)) answers[k] = v;
      else if (typeof v === 'boolean') answers[k] = v;
      else if (Array.isArray(v)) answers[k] = v.filter((x) => typeof x === 'string').slice(0, 15).map((x) => x.slice(0, 60));
    }
  }
  return { answers, readyToBuy: q.ready_to_buy === true };
}

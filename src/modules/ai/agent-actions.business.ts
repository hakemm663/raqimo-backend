/**
 * Pure rules for the autonomous business agent's tools (no I/O, unit-tested):
 * who may run each tool, how much autonomy it may have, idempotency keys,
 * smart assignment, lead qualification (A1's playbook) and caption grounding.
 *
 * The Python agent mirrors the qualification rules in ai-agent/app/playbook.py to
 * steer the conversation; THIS copy is the authority for what is recorded.
 */
import { createHash } from 'node:crypto';

export const BUSINESS_AGENT_ACTIONS = [
  'create_service', 'draft_social_post', 'send_payment_link', 'close_deal', 'assign_task_smart',
  'invite_employee', 'notify_owner', 'update_lead_qualification', 'start_onboarding',
  'send_trial_link', 'request_discount_approval', 'approve_discount', 'hand_off_to_human',
] as const;
export type BusinessAction = (typeof BUSINESS_AGENT_ACTIONS)[number];
export type Autonomy = 'suggest' | 'approve' | 'auto';

/**
 * roles: who may run it (re-checked on execute, RLS checks again).
 * auto: 'yes' → may run without a click when the business chose ai_autonomy='auto';
 *       'draft_only' → only the draft variant; 'opt_in' → only if sales_playbook.auto_send_payment_links;
 *       'ask' → only asks the owner (an approval card), so it runs at 'approve' too (R3);
 *       'never' → always needs a person.
 */
export const AGENT_ACTION_POLICY: Record<BusinessAction, { roles: readonly string[]; risk: 'low' | 'high'; auto: 'yes' | 'draft_only' | 'opt_in' | 'channel' | 'ask' | 'never'; entity: string }> = {
  create_service: { roles: ['owner', 'admin'], risk: 'high', auto: 'never', entity: 'products' },
  draft_social_post: { roles: ['owner', 'admin', 'sales'], risk: 'high', auto: 'draft_only', entity: 'social_posts' },
  send_payment_link: { roles: ['owner', 'admin', 'accountant', 'sales'], risk: 'high', auto: 'opt_in', entity: 'invoices' },
  close_deal: { roles: ['owner', 'admin', 'sales'], risk: 'high', auto: 'opt_in', entity: 'deals' },
  assign_task_smart: { roles: ['owner', 'admin'], risk: 'low', auto: 'yes', entity: 'tasks' },
  invite_employee: { roles: ['owner', 'admin'], risk: 'high', auto: 'never', entity: 'business_members' },
  notify_owner: { roles: ['owner', 'admin', 'accountant', 'sales', 'staff'], risk: 'low', auto: 'yes', entity: 'notifications' },
  update_lead_qualification: { roles: ['owner', 'admin', 'sales'], risk: 'low', auto: 'yes', entity: 'lead_qualifications' },
  start_onboarding: { roles: ['owner', 'admin'], risk: 'low', auto: 'yes', entity: 'projects' },
  // Owner decision 2: Raqimo's own close = free trial sign-up link (no money). Customer-facing → approve,
  // unless the business is on autopilot or the chat's channel is set to auto (server-side channel data).
  send_trial_link: { roles: ['owner', 'admin', 'sales'], risk: 'low', auto: 'channel', entity: 'customers' },
  // Owner decision 3: a discount the playbook did not pre-approve only becomes a request to the owner.
  request_discount_approval: { roles: ['owner', 'admin', 'sales'], risk: 'low', auto: 'ask', entity: 'ai_tool_calls' },
  approve_discount: { roles: ['owner', 'admin'], risk: 'high', auto: 'never', entity: 'deals' },
  // Owner decision 4: who takes the chat is decided here per scenario; the owner is always told.
  hand_off_to_human: { roles: ['owner', 'admin', 'sales', 'staff'], risk: 'low', auto: 'yes', entity: 'social_conversations' },
};

/** Existing tools A2 marks low-risk (auto-eligible). move_deal only when not won/lost. */
const LOW_RISK_EXISTING = new Set([
  'create_task', 'add_task_comment', 'update_task_status', 'schedule_follow_up', 'log_activity', 'complete_follow_up',
  'create_lead', 'update_lead_status', 'qualify_lead', 'create_deal', 'move_deal',
]);

export function isBusinessAction(tool: string): tool is BusinessAction {
  return (BUSINESS_AGENT_ACTIONS as readonly string[]).includes(tool);
}

export function autonomyLevel(v: unknown): Autonomy {
  return v === 'suggest' || v === 'auto' ? v : 'approve';
}

/**
 * What may happen for this tool at this business's autonomy level. Server-side authority.
 * ctx.channelAuto comes from the chat's channel row (social_channels.ai_mode='auto'), never from the model.
 */
export function autonomyFor(tool: string, level: unknown, args: Record<string, unknown> = {}, playbook?: unknown, ctx: { channelAuto?: boolean } = {}): Autonomy {
  const lv = autonomyLevel(level);
  if (lv === 'suggest') return lv;
  if (isBusinessAction(tool) && AGENT_ACTION_POLICY[tool].auto === 'channel') return lv === 'auto' || ctx.channelAuto === true ? 'auto' : 'approve';
  if (isBusinessAction(tool) && AGENT_ACTION_POLICY[tool].auto === 'ask') return 'auto';
  if (lv !== 'auto') return lv;
  if (!isBusinessAction(tool)) {
    if (!LOW_RISK_EXISTING.has(tool)) return 'approve';
    return tool === 'move_deal' && ['won', 'lost'].includes(String(args.stage)) ? 'approve' : 'auto';
  }
  switch (AGENT_ACTION_POLICY[tool].auto) {
    case 'yes': return 'auto';
    case 'draft_only': return (args.mode ?? 'draft') === 'draft' ? 'auto' : 'approve';
    case 'opt_in': return (playbook as any)?.auto_send_payment_links === true ? 'auto' : 'approve';
    default: return 'approve';
  }
}

/** Stable key for "the same request": business + tool + arguments (keys starting with _ are ours, not the model's). */
export function idemKey(b: string, tool: string, args: Record<string, unknown>): string {
  const stable = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === 'object') {
      return Object.keys(v as object).filter((k) => !k.startsWith('_')).sort()
        .reduce((o, k) => ({ ...o, [k]: stable((v as any)[k]) }), {} as Record<string, unknown>);
    }
    return typeof v === 'string' ? v.trim().toLowerCase() : v;
  };
  return createHash('sha256').update(`${b}|${tool}|${JSON.stringify(stable(args))}`).digest('hex').slice(0, 32);
}

// ── Smart assignment ───────────────────────────────────────────────────────────
export interface WorkloadMember {
  userId: string; role: string; name?: string; jobTitle?: string | null; active?: number; overdue?: number; estimatedHoursThisWeek?: number; onLeaveToday?: boolean;
}
export interface Pick { userId: string; name: string; role: string; reason: string; fallback: boolean }

const load = (m: WorkloadMember) => (Number(m.overdue) || 0) * 3 + (Number(m.active) || 0) + (Number(m.estimatedHoursThisWeek) || 0) * 0.5;
const leastBusy = (list: WorkloadMember[]) => [...list].sort((x, y) => load(x) - load(y) || String(x.name ?? '').localeCompare(String(y.name ?? '')))[0];

/** Job title match (e.g. 'Onboarding') → role → owner (then admin); least busy and not on leave within each. */
export function pickAssignee(members: WorkloadMember[], role?: string | null, jobTitle?: string | null): Pick | null {
  const avail = (members ?? []).filter((m) => m && m.userId && !m.onLeaveToday);
  const out = (m: WorkloadMember, reason: string, fallback: boolean): Pick => ({ userId: m.userId, name: m.name || m.role, role: m.role, reason, fallback });
  const jt = jobTitle?.trim().toLowerCase();
  if (jt) {
    const m = leastBusy(avail.filter((x) => (x.jobTitle ?? '').toLowerCase().includes(jt) && (!role || x.role === role || x.role === 'staff' || x.role === 'sales')));
    if (m) return out(m, `${jobTitle}, least busy (${m.active ?? 0} open, ${m.overdue ?? 0} overdue)`, false);
  }
  if (role) {
    const m = leastBusy(avail.filter((x) => x.role === role));
    if (m) return out(m, `${role}, least busy (${m.active ?? 0} open, ${m.overdue ?? 0} overdue)`, false);
  } else {
    const m = leastBusy(avail.filter((x) => !['viewer', 'courier', 'cashier'].includes(x.role)));
    if (m) return out(m, `least busy (${m.active ?? 0} open, ${m.overdue ?? 0} overdue)`, false);
  }
  const owner = leastBusy(avail.filter((x) => x.role === 'owner')) ?? leastBusy(avail.filter((x) => x.role === 'admin'));
  return owner ? out(owner, role ? `nobody on the team has the role ${role}; the ${owner.role} takes it` : owner.role, !!role) : null;
}

// ── Onboarding template (A1, trigger deal_won) ─────────────────────────────────
export interface TemplateItem { title: string; role?: string | null; job_title?: string | null; due_days?: number; priority?: string; description?: string; estimate_minutes?: number; only_if?: string }
export const DEFAULT_ONBOARDING: TemplateItem[] = [
  { title: 'Confirm payment & send receipt', role: 'accountant', due_days: 0 },
  { title: 'Create client workspace with right business type', role: 'staff', job_title: 'Onboarding', due_days: 0 },
  { title: 'Kick-off call: collect products, team, logo, tax info', role: 'sales', job_title: 'Sales', due_days: 1 },
  { title: 'Import products/services + opening stock', role: 'staff', job_title: 'Onboarding', due_days: 2 },
  { title: 'Invite client team & set roles', role: 'staff', job_title: 'Onboarding', due_days: 3 },
  { title: 'Connect WhatsApp/IG/Messenger + health check', role: 'staff', job_title: 'Support', due_days: 4, only_if: 'wants_social_setup' },
  { title: 'Design 3 launch posts', role: 'staff', job_title: 'Creative', due_days: 5, only_if: 'wants_social_setup' },
  { title: '30-min training session', role: 'staff', job_title: 'Support', due_days: 5 },
  { title: 'Day-7 check-in & upgrade review', role: 'sales', job_title: 'Sales', due_days: 7 },
];

/** Template items from the DB (snake_case or camelCase), checked and capped. */
export function templateItems(raw: unknown): TemplateItem[] | null {
  if (!Array.isArray(raw) || !raw.length) return null;
  const out = raw.slice(0, 30).map((i: any) => ({
    title: typeof i?.title === 'string' ? i.title.trim().slice(0, 300) : '',
    role: typeof i?.role === 'string' ? i.role : null,
    due_days: Number.isInteger(Number(i?.due_days ?? i?.dueDays)) ? Math.max(0, Math.min(365, Number(i?.due_days ?? i?.dueDays))) : 0,
    priority: typeof i?.priority === 'string' ? i.priority : undefined,
    description: typeof i?.description === 'string' ? i.description.slice(0, 2000) : undefined,
    estimate_minutes: Number.isInteger(Number(i?.estimate_minutes ?? i?.estimateMinutes)) ? Number(i?.estimate_minutes ?? i?.estimateMinutes) : undefined,
    job_title: typeof (i?.job_title ?? i?.jobTitle) === 'string' ? String(i?.job_title ?? i?.jobTitle).slice(0, 80) : (/^\[job_title:\s*([^\]]+)\]/i.exec(String(i?.description ?? ''))?.[1]?.trim() ?? null),
    only_if: [i?.only_if, i?.onlyIf, i?.condition].find((x) => typeof x === 'string') as string | undefined,
  })).filter((i) => i.title);
  return out.length ? out : null;
}

// ── Lead qualification (A1) ────────────────────────────────────────────────────
const BUSINESS_TYPES = ['freelancer', 'agency', 'services', 'retail', 'pharmacy', 'furniture', 'restaurant', 'ecommerce', 'other'];
const NEEDS = ['invoicing', 'pos', 'stock', 'crm', 'social_inbox', 'team_hr', 'projects', 'ai', 'delivery'];
const CHANNELS = ['whatsapp', 'instagram', 'messenger'];
const AR_DIGITS: Record<string, string> = { '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9' };
const latinDigits = (s: string) => s.replace(/[٠-٩]/g, (d) => AR_DIGITS[d]);

const int = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.floor(v);
  if (typeof v === 'string') { const m = latinDigits(v).match(/\d[\d,]*/); return m ? Number(m[0].replace(/,/g, '')) : undefined; }
  return undefined;
};
const bool = (v: unknown): boolean | undefined => {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['yes', 'true', 'y', 'اه', 'ايوه', 'أيوه', 'نعم'].includes(s)) return true;
    if (['no', 'false', 'n', 'لا', 'لأ'].includes(s)) return false;
  }
  return undefined;
};
const list = (v: unknown, allowed: string[]) =>
  [...new Set((Array.isArray(v) ? v : typeof v === 'string' ? [v] : []).map((x) => String(x).trim().toLowerCase()).filter((x) => allowed.includes(x)))];

/** Only A1's keys with the right types survive; model/lead text never becomes a column. */
export function cleanAnswers(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const a: Record<string, unknown> = {};
  const bt = typeof r.business_type === 'string' ? r.business_type.trim().toLowerCase() : '';
  if (bt) a.business_type = BUSINESS_TYPES.includes(bt) ? bt : 'other';
  for (const k of ['business_name', 'city', 'country', 'contact_phone', 'contact_email']) {
    if (typeof r[k] === 'string' && (r[k] as string).trim()) a[k] = (r[k] as string).trim().slice(0, 160);
  }
  if (a.contact_email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(a.contact_email))) delete a.contact_email;
  if (a.contact_phone && latinDigits(String(a.contact_phone)).replace(/\D/g, '').length < 8) delete a.contact_phone;
  for (const k of ['team_size', 'branches', 'monthly_invoices', 'budget_monthly_egp']) {
    const n = int(r[k]); if (n !== undefined && n <= 10_000_000) a[k] = n;
  }
  const needs = list(r.main_needs, NEEDS); if (needs.length) a.main_needs = needs;
  const ch = list(r.channels, CHANNELS); if (ch.length) a.channels = ch;
  if (typeof r.current_tool === 'string' && ['paper', 'excel', 'other_app', 'none'].includes(r.current_tool)) a.current_tool = r.current_tool;
  if (typeof r.timeline === 'string' && ['now', 'this_month', 'later'].includes(r.timeline)) a.timeline = r.timeline;
  for (const k of ['decision_maker', 'wants_social_setup', 'can_pay_egp_card']) { const b = bool(r[k]); if (b !== undefined) a[k] = b; }
  return a;
}

/** Owner-approved discount offers from sales_playbook.offers: [{name, kind:'annual'|'percent', value}]. */
export interface DiscountOffer { name: string; kind: 'annual' | 'percent'; value: number }
export function discountOffers(playbook?: any): DiscountOffer[] {
  if (!Array.isArray(playbook?.offers)) return [];
  return playbook.offers.slice(0, 20)
    .filter((o: any) => typeof o?.name === 'string' && (o?.kind === 'annual' || o?.kind === 'percent'))
    .map((o: any) => ({ name: String(o.name).slice(0, 80), kind: o.kind, value: Math.max(0, Math.min(100, Number(o.value) || 0)) }));
}
/**
 * Is this discount already approved by the owner? percent: an approved percent offer ≥ the requested value;
 * annual: any approved annual offer. Billing has monthly plans only (StartCheckoutDto.plan; no billing cycle),
 * so annual billing is ALWAYS an offer the owner approved and arranges, never an automatic checkout.
 */
export function approvedDiscount(playbook: any, kind: string, value?: number): DiscountOffer | null {
  const list = discountOffers(playbook);
  if (kind === 'annual') return list.find((o) => o.kind === 'annual') ?? null;
  if (kind === 'percent' && Number.isFinite(value)) return list.filter((o) => o.kind === 'percent' && o.value >= (value as number)).sort((x, y) => x.value - y.value)[0] ?? null;
  return null;
}

/** Raqimo Teck sells Raqimo itself: close = free-trial sign-up, not an invoice link (owner decision 2). */
export function isRaqimoSeller(profile?: { website_url?: string | null } | null, playbook?: any): boolean {
  return playbook?.preset === 'raqimo_saas' || RAQIMO_HOST.test(String(profile?.website_url ?? ''));
}
export const PLAN_IDS = ['starter', 'pro', 'business'] as const;
/** The app's existing sign-up route (/auth?mode=signup, raqimo-web App.tsx) with the plan to pre-select. */
export function trialLink(appOrigin: string, plan: string, socialSetup = false): string {
  const u = new URL('/auth', appOrigin);
  u.searchParams.set('mode', 'signup');
  u.searchParams.set('plan', (PLAN_IDS as readonly string[]).includes(plan) ? plan : 'pro');
  if (socialSetup) u.searchParams.set('addon', 'social_setup');
  u.searchParams.set('ref', 'ai');
  return u.toString();
}

// ── Hand-off routing (owner decision 4) ────────────────────────────────────────
export type HandoffScenario = 'buying' | 'technical' | 'complaint' | 'other';
/** Playbook hand-off reasons (and explicit scenarios) → who takes the chat. */
export function handoffScenario(reason: unknown): HandoffScenario {
  const r = String(reason ?? '');
  if (['buying', 'technical', 'complaint', 'other'].includes(r)) return r as HandoffScenario;
  if (['discount_request', 'price', 'no_progress', 'ready_to_buy'].includes(r)) return 'buying';
  if (['complaint_or_refund', 'legal_or_data', 'billing_problem'].includes(r)) return 'complaint';
  if (['onboarding', 'technical_question', 'setup'].includes(r)) return 'technical';
  return 'other';
}

export const RAQIMO_OFFERS = [{ key: 'starter', name: 'Starter', price: 799 }, { key: 'pro', name: 'Pro', price: 1199 }, { key: 'business', name: 'Business', price: 2999 }];
const RAQIMO_HOST = /^https?:\/\/([a-z0-9-]+\.)*(raqmio|raqimo)\.com(\/|$)/i;

export function offersFor(profile?: { website_url?: string | null } | null, playbook?: any): { key: string; name: string; price: number }[] {
  if (Array.isArray(playbook?.offers)) {
    const out = playbook.offers.slice(0, 20).filter((o: any) => typeof o?.name === 'string' && !o?.kind && int(o?.price) !== undefined)
      .map((o: any) => ({ key: String(o.key ?? o.name).toLowerCase().slice(0, 40), name: String(o.name).slice(0, 80), price: int(o.price) as number }));
    if (out.length) return out;
  }
  return playbook?.preset === 'raqimo_saas' || RAQIMO_HOST.test(String(profile?.website_url ?? '')) ? RAQIMO_OFFERS : [];
}

function recommend(a: Record<string, any>, offers: { key: string; name: string; price: number }[]) {
  if (!offers.length) return null;
  const by = Object.fromEntries(offers.map((o) => [o.key, o]));
  if (by.starter && by.pro && by.business) {
    const needs = new Set<string>(a.main_needs ?? []);
    const team = a.team_size as number | undefined;
    if (needs.has('social_inbox') || needs.has('ai') || (team !== undefined && team > 20)) return by.business;
    if (['pos', 'stock', 'crm', 'projects', 'team_hr', 'delivery'].some((n) => needs.has(n)) || (team !== undefined && team >= 4) || (a.monthly_invoices ?? 0) > 50) return by.pro;
    if (needs.size && [...needs].every((n) => n === 'invoicing')) return by.starter;
    return null;
  }
  if (offers.length === 1) return offers[0]; // one thing to sell: that is the offer (same rule as playbook.py)
  if (a.budget_monthly_egp === undefined) return null;
  const ranked = [...offers].sort((x, y) => x.price - y.price);
  return ranked.filter((o) => o.price <= a.budget_monthly_egp).pop() ?? ranked[0];
}

const ASK_ORDER = ['business_type', 'main_needs', 'team_size', 'channels', 'timeline', 'decision_maker', 'can_pay_egp_card', 'budget_monthly_egp', 'contact'];
export type LeadStage = 'new' | 'qualifying' | 'qualified' | 'ready_to_buy' | 'not_fit';
/** Qualification stage → deals.stage. */
export const DEAL_STAGE_FOR: Record<LeadStage, string> = { new: 'new', qualifying: 'new', qualified: 'qualified', ready_to_buy: 'negotiation', not_fit: 'lost' };

/** A1's score and fit. `notFit` is a reason the lead gave (e.g. "said no", "job seeker"). */
export function qualify(raw: unknown, opts: { profile?: { website_url?: string | null } | null; playbook?: any; notFit?: string | null; readyToBuy?: boolean } = {}) {
  const a = cleanAnswers(raw) as Record<string, any>;
  const offers = offersFor(opts.profile, opts.playbook);
  const offer = recommend(a, offers);
  let score = 0;
  if (a.business_type) score += 20;
  if (a.main_needs?.length) score += 25;
  if (a.decision_maker === true) score += 15;
  score += a.timeline === 'now' ? 15 : a.timeline === 'this_month' ? 10 : 0;
  if (offer && a.budget_monthly_egp !== undefined && a.budget_monthly_egp >= offer.price) score += 15;
  if (a.contact_phone || a.contact_email) score += 10;
  score = Math.min(score, 100);
  const minPrice = offers.length ? Math.min(...offers.map((o) => o.price)) : undefined;
  const abroad = typeof a.country === 'string' && !/^(egypt|eg|مصر)$/i.test(a.country.trim());
  // Owner decision 6: leads outside Egypt are fine when they can pay in EGP by card.
  const notFit = opts.notFit?.trim()
    || (abroad && a.can_pay_egp_card === false ? 'cannot_pay_egp_by_card' : null)
    || (minPrice !== undefined && a.budget_monthly_egp !== undefined && a.budget_monthly_egp < minPrice ? 'budget_below_cheapest_offer' : null);
  const rule = !!a.business_type && !!a.main_needs?.length && (['now', 'this_month'].includes(a.timeline) || a.decision_maker === true);
  const fit: 'fit' | 'not_fit' | 'unknown' = notFit ? 'not_fit' : rule && score >= 60 ? 'fit' : 'unknown';
  const contact = !!(a.contact_phone || a.contact_email);
  const stage: LeadStage = fit === 'not_fit' ? 'not_fit'
    // G4 (same rule as playbook.py): only Raqimo's trial close needs a matched plan; other sellers' drafts are priced server-side.
    : fit === 'fit' && (offer || !isRaqimoSeller(opts.profile, opts.playbook)) && contact && opts.readyToBuy ? 'ready_to_buy'
      : fit === 'fit' ? 'qualified' : Object.keys(a).length ? 'qualifying' : 'new';
  const missing = ASK_ORDER.filter((k) => (k === 'contact' ? !contact : k === 'budget_monthly_egp' ? !offer && a[k] === undefined
    : k === 'can_pay_egp_card' ? abroad && a[k] === undefined : a[k] === undefined));
  const nextAction = fit === 'not_fit' ? { type: 'none', reason: notFit }
    : stage === 'ready_to_buy' ? { type: isRaqimoSeller(opts.profile, opts.playbook) ? 'send_trial_link' : 'send_payment_link' }
      : fit === 'fit' && offer && !missing.length ? { type: 'create_deal' }
        : missing.length ? { type: 'ask_question', question_key: missing[0] } : { type: 'none' };
  // F2 (same rule as playbook.py): Raqimo's one-time Social setup add-on only when the lead asked for it / has no
  // working Meta setup. This string is what the reply pitches and what the trial link's social_setup flag reads.
  const social = !!offer && isRaqimoSeller(opts.profile, opts.playbook) && a.wants_social_setup === true;
  return { answers: a, fit, fitScore: score, stage, recommendedOffer: offer ? `${offer.name}${social ? ' + Social setup' : ''}` : null, notFitReason: notFit, nextAction, missing };
}

// ── F1: a link is promised only when the SERVER sends one (backstop for the agent's own guard) ─────────
export const LINK_ACTIONS = ['send_trial_link', 'send_payment_link'];
export const PROMISES_LINK = new RegExp([
  String.raw`\b(i'?ll|i will|we'?ll|we will|let me|going to|gonna|i'?m sending|sending you|will send|here'?s|here is|i'?ve sent|i sent)\b[^.!?\n]{0,60}\blinks?\b`,
  String.raw`\b(payment|subscription|trial|sign[- ]?up|checkout|pay) links?\b`,
  String.raw`\byou'?ll (get|receive) (it|the link|the message|a message)\b`,
  String.raw`(هبعت|هابعت|هبعتلك|هابعتلك|حبعت|ابعتلك|هبعتهولك|هرسل|هرسلك|سأرسل|سارسل|هنبعت|بعتلك|بعتتلك)[^.!?؟\n]{0,40}(لينك|رابط)`,
  String.raw`(لينك|رابط) (ال)?(دفع|اشتراك|تجرب[ةه]|تسجيل)`,
  String.raw`(هتستلم|هيوصلك|هتوصلك|هيجيلك|هتجيلك)\s+(ال)?(رسال[ةه]|لينك|رابط)`,
].join('|'), 'i');
const SAFE_LINE = { en: 'A teammate will confirm the next step with you shortly.', ar: 'حد من الفريق هيأكد معاك الخطوة الجاية قريب.' };
const CONTACT_Q = { en: "What's the best phone or email to send your account details to?", ar: 'ممكن رقم موبايل أو إيميل أبعتلك عليه تفاصيل الحساب؟' };

/** Drops sentences promising a link unless the server's next step IS a link; adds a server-owned safe line instead. */
export function guardLinkPromise(reply: string | null, nextAction: { type?: string; question_key?: string } | null | undefined): string | null {
  if (!reply || (nextAction?.type && LINK_ACTIONS.includes(nextAction.type))) return reply;
  const parts = reply.split(/(?<=[.!?؟\n])\s*/);
  if (!parts.some((p) => PROMISES_LINK.test(p))) return reply;
  const kept = parts.filter((p) => p.trim() && !PROMISES_LINK.test(p));
  const lang = /[؀-ۿ]/.test(reply) ? 'ar' : 'en';
  const line = nextAction?.type === 'ask_question' && nextAction.question_key === 'contact' ? CONTACT_Q[lang] : SAFE_LINE[lang];
  if (!kept.join(' ').includes(line)) kept.push(line);
  return kept.join(' ').trim();
}

// ── Caption grounding ──────────────────────────────────────────────────────────
/** Prices written next to a currency in a caption (EGP / LE / ج.م / جنيه), as numbers. */
export function pricesIn(text: string): number[] {
  const t = latinDigits(text ?? '').replace(/٬/g, ',');
  const out: number[] = [];
  const rx = /(\d[\d,]*(?:\.\d+)?)\s*(?:egp|l\.?e\b|ج\.?\s?م|جنيه|جم\b)|(?:egp|l\.?e)\s*(\d[\d,]*(?:\.\d+)?)/gi;
  for (const m of t.matchAll(rx)) {
    const n = Number(String(m[1] ?? m[2]).replace(/,/g, ''));
    if (Number.isFinite(n) && n > 0) out.push(n);
  }
  return [...new Set(out)];
}


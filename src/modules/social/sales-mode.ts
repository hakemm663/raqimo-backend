import type { SupabaseClient } from '@supabase/supabase-js';
import { loadSalesContext, ModelQualification, QualificationWrite, readModelQualification, SalesContext } from '../businesses/sales-context';
import { handoffScenario, PLAN_IDS, qualify } from '../ai/agent-actions.business';

/**
 * AI salesperson ("sales mode") on the agent's existing POST /v1/reply. Shared by the live webhook
 * auto-reply (service role, pinned to the channel's business) and POST /ai/simulate-lead (caller's JWT).
 * The agent contract (team board, A2 ↔ A5): request gains optional `sales`; response gains optional
 * `qualification`, `next_action`, `missing_questions`. Absent → nothing recorded (backward compatible).
 */

export interface ReplyTurn { role: 'customer' | 'business'; text: string }
export interface CatalogItem { name: string; price: number | null; description: string | null }

export function catalogFrom(products: any[] | null | undefined): CatalogItem[] {
  return (products ?? []).filter((p: any) => p.is_active !== false).slice(0, 80).map((p: any) => ({
    name: String(p.name).slice(0, 200), price: p.unit_price != null ? Number(p.unit_price) : null,
    description: p.description ? String(p.description).slice(0, 500) : null,
  }));
}

/** Text used to look up knowledge: the lead's last two messages. */
export function knowledgeQuery(history: ReplyTurn[]): string {
  return history.filter((h) => h.role === 'customer').slice(-2).map((h) => h.text).join(' ').slice(0, 300);
}

export async function salesBlock(db: SupabaseClient, businessId: string, history: ReplyTurn[], customerId: string | null): Promise<SalesContext | null> {
  try {
    return await loadSalesContext(db, businessId, { query: knowledgeQuery(history), customerId });
  } catch {
    return null; // the reply still goes out without sales context
  }
}

export interface AgentSalesResult {
  /** The lead's answers + buy signal as the model read them (untrusted; fit/stage are NOT taken from here). */
  model: ModelQualification | null;
  missingQuestions: string[];
  nextAction: { type: string; question_key?: string; reason?: string } | null;
}

export function readSalesResult(a: any): AgentSalesResult {
  const na = a?.next_action && typeof a.next_action === 'object' && typeof a.next_action.type === 'string'
    ? {
      type: String(a.next_action.type).slice(0, 40),
      ...(typeof a.next_action.question_key === 'string' ? { question_key: a.next_action.question_key.slice(0, 40) } : {}),
      ...(typeof a.next_action.reason === 'string' ? { reason: a.next_action.reason.slice(0, 300) } : {}),
    }
    : null;
  return {
    model: readModelQualification(a?.qualification),
    missingQuestions: Array.isArray(a?.missing_questions) ? a.missing_questions.filter((k: unknown) => typeof k === 'string').slice(0, 30) : [],
    nextAction: na,
  };
}

/**
 * The server's verdict: stored answers + the model's new answers, scored by A1's rules (qualify(),
 * shared with the agent tools). The model contributes answers and at most "ready to buy"; it can never
 * set fit, score or stage itself, and never won / lost.
 */
export function serverQualification(prevAnswers: unknown, model: ModelQualification, sales: SalesContext | null): QualificationWrite {
  const merged = { ...(prevAnswers && typeof prevAnswers === 'object' && !Array.isArray(prevAnswers) ? prevAnswers as object : {}), ...model.answers };
  const q = qualify(merged, { profile: sales ? { website_url: sales.profile.website_url } : null, playbook: sales?.playbook, readyToBuy: model.readyToBuy });
  return {
    answers: q.answers, fit: q.fit, fit_score: q.fitScore, stage: q.stage,
    next_action: q.nextAction ? JSON.parse(JSON.stringify(q.nextAction)) : null,
    missing_questions: (q.missing as string[]).slice(0, 50),
    recommended_offer: q.recommendedOffer ? String(q.recommendedOffer).slice(0, 500) : null,
  };
}

/**
 * Upserts lead_qualifications for one customer with the server-computed verdict. Lead fields only —
 * no deal, no message. A won / lost lead keeps its stage (the chat cannot reopen a closed sale).
 */
export async function recordQualification(
  db: SupabaseClient,
  o: { businessId: string; customerId: string; conversationId: string | null; model: ModelQualification; sales: SalesContext | null; source: 'ai' | 'manual'; userId?: string | null },
) {
  const { data: prev } = await db.from('lead_qualifications').select('answers, stage')
    .eq('business_id', o.businessId).eq('customer_id', o.customerId).maybeSingle();
  const q = serverQualification(prev?.answers, o.model, o.sales);
  const closed = prev?.stage === 'won' || prev?.stage === 'lost';
  const row = {
    business_id: o.businessId, customer_id: o.customerId, ...(o.conversationId ? { conversation_id: o.conversationId } : {}),
    answers: q.answers, fit: q.fit, fit_score: q.fit_score, stage: closed ? prev!.stage : q.stage,
    next_action: q.next_action, missing_questions: q.missing_questions, recommended_offer: q.recommended_offer,
    source: o.source, ...(o.userId ? { updated_by: o.userId } : {}),
  };
  const { data, error } = await db.from('lead_qualifications').upsert(row, { onConflict: 'customer_id' })
    .select('customer_id, answers, fit, fit_score, stage, next_action, missing_questions, recommended_offer, updated_at').maybeSingle();
  if (error) return { row: null, error, verdict: q };
  return { row: data, error: null, verdict: q };
}

// ── Live actions on the chat path (A3's tools via runAuto) ─────────────────────
/** The three business actions the chat path may run. */
export type LiveTool = 'send_trial_link' | 'hand_off_to_human' | 'request_discount_approval' | 'send_payment_link';

/** send_trial_link args from the server verdict: plan = the recommended offer ("Pro + Social Media Setup" → pro). */
export function trialArgs(customerId: string, dealId: string | null, v: Pick<QualificationWrite, 'recommended_offer' | 'answers'>): Record<string, unknown> {
  const offer = String(v.recommended_offer ?? '').toLowerCase();
  const plan = PLAN_IDS.find((p) => offer.startsWith(p)) ?? 'pro';
  return { customer_id: customerId, ...(dealId ? { deal_id: dealId } : {}), plan, social_setup: v.answers?.wants_social_setup === true || /social|سوشيال/.test(offer) };
}

const DISCOUNT_KINDS = ['percent', 'amount', 'annual', 'other'] as const;
/**
 * The lead asked for a discount: the agent's `request_discount_approval` next action, or its
 * `discount_request` hand-off. `requested` is the lead's own words (data, ≤300 chars) — A3's
 * request_discount_approval checks it against the owner's pre-approved offers before asking.
 */
export function discountAsk(a: any, lastCustomer: string): { requested: string; kind: string; value?: number } | null {
  const na = a?.next_action && typeof a.next_action === 'object' ? a.next_action : null;
  const asked = na?.type === 'request_discount_approval' || a?.handoff_reason === 'discount_request';
  if (!asked) return null;
  const requested = String(lastCustomer || na?.reason || 'Discount request').trim().slice(0, 300);
  const kind = DISCOUNT_KINDS.includes(na?.kind) ? na.kind : 'other';
  const value = typeof na?.value === 'number' && Number.isFinite(na.value) && na.value > 0 ? na.value : undefined;
  return { requested, kind, ...(value !== undefined ? { value } : {}) };
}

/**
 * What the chat path runs for one agent reply — the same rules as SocialService.runAgent
 * (hand-off; trial link when the SERVER verdict says ready to buy; discount approval when asked).
 * The simulator only reports this list; it never executes it.
 */
export function plannedActions(a: any, verdict: Pick<QualificationWrite, 'next_action' | 'recommended_offer' | 'answers'> | null, lastCustomer: string,
  ids: { customerId: string | null; conversationId: string | null; dealId?: string | null }): { tool: LiveTool; args: Record<string, unknown> }[] {
  const out: { tool: LiveTool; args: Record<string, unknown> }[] = [];
  if (a?.handoff) {
    out.push({ tool: 'hand_off_to_human', args: { conversation_id: ids.conversationId, customer_id: ids.customerId, deal_id: ids.dealId ?? null,
      reason: handoffScenario(a.handoff_scenario ?? a.qualification?.handoff_scenario ?? a.handoff_reason),
      note: typeof a.handoff_reason === 'string' ? a.handoff_reason.slice(0, 300) : null } });
  } else if (verdict?.next_action?.type === 'send_trial_link') {
    out.push({ tool: 'send_trial_link', args: trialArgs(ids.customerId ?? '', ids.dealId ?? null, verdict) });
  } else if (verdict?.next_action?.type === 'send_payment_link') {
    // G4: any other seller's ready lead → the owner's "ready to pay" card (A3's queueLeadPayment), never a sent link.
    const offer = verdict.recommended_offer ?? (typeof a?.qualification?.recommended_offer === 'string' ? a.qualification.recommended_offer.slice(0, 200) : null);
    out.push({ tool: 'send_payment_link', args: { customer_id: ids.customerId, deal_id: ids.dealId ?? null, conversation_id: ids.conversationId, recommended_offer: offer } });
  }
  const ask = discountAsk(a, lastCustomer);
  if (ask) out.push({ tool: 'request_discount_approval', args: { customer_id: ids.customerId, conversation_id: ids.conversationId, deal_id: ids.dealId ?? null, ...ask } });
  return out;
}

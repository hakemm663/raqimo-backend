import { BadRequestException } from '@nestjs/common';
import { BUSINESS_AGENT_ACTIONS } from '../agent-actions.business';

/** Agent actions beyond money (CRM, follow-ups, tasks, HR, chats). Prepared as proposals; executed only on confirm. */
export const AGENT_ACTIONS = [
  'create_lead', 'update_lead_status', 'qualify_lead', 'create_deal', 'move_deal', 'schedule_follow_up',
  'log_activity', 'complete_follow_up', 'create_task', 'update_task_status', 'add_task_comment', 'decide_leave', 'reply_to_chat', 'assign_conversation',
  'start_project_from_deal', 'create_recurring_invoice', 'set_recurring_invoice_status', 'set_customer_reminders', 'set_budget',
  'adjust_stock', 'create_proposal',
  ...BUSINESS_AGENT_ACTIONS,
] as const;
export type AgentAction = (typeof AGENT_ACTIONS)[number];

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const STAGE_LABEL: Record<string, [string, string]> = {
  new: ['New', 'جديدة'], qualified: ['Qualified', 'مؤهلة'], proposal: ['Proposal sent', 'عرض سعر'],
  negotiation: ['Negotiation', 'تفاوض'], won: ['Won', 'تم الفوز'], lost: ['Lost', 'خسارة'],
};
export const ENUMS: Record<string, readonly string[]> = {
  status: ['new', 'contacted', 'qualified', 'unqualified'],
  stage: ['new', 'qualified', 'proposal', 'negotiation', 'won', 'lost'],
  followKind: ['follow_up', 'call', 'meeting', 'whatsapp', 'email'],
  logKind: ['call', 'meeting', 'whatsapp', 'email', 'note'],
  priority: ['none', 'low', 'medium', 'high', 'urgent'],
  taskStatus: ['backlog', 'todo', 'in_progress', 'review', 'blocked', 'done', 'cancelled'],
  decision: ['approved', 'rejected'],
  source: ['instagram', 'facebook', 'whatsapp', 'tiktok', 'website', 'referral', 'walk_in', 'phone', 'event', 'other'],
  frequency: ['weekly', 'monthly', 'quarterly', 'yearly'],
  recurringStatus: ['active', 'paused'],
};
export const FREQ_LABEL: Record<string, [string, string]> = {
  weekly: ['every week', 'كل أسبوع'], monthly: ['every month', 'كل شهر'], quarterly: ['every quarter', 'كل ربع سنة'], yearly: ['every year', 'كل سنة'],
};
/** The budget for this category (case-insensitive), or the all-spending budget when category is null. */
export function sameBudget<T extends { category: string | null }>(rows: T[], cat: string | null): T | undefined {
  return rows.find((x) => (x.category === null ? cat === null : cat !== null && x.category.trim().toLowerCase() === cat.toLowerCase()));
}
/** Model line items → checked invoice lines (description, quantity > 0, price ≥ 0), or null if any is bad. */
export function lines(v: unknown) {
  if (!Array.isArray(v) || !v.length || v.length > 50) return null;
  const out = v.map((i: any) => ({ description: str(i?.description, 300), quantity: num(i?.quantity) ?? 1, unitPrice: num(i?.unit_price) }));
  return out.every((i) => i.description && Number.isFinite(i.quantity) && i.quantity > 0 && Number.isFinite(i.unitPrice) && (i.unitPrice as number) >= 0)
    ? (out as { description: string; quantity: number; unitPrice: number }[]) : null;
}
/** The model's arguments never reach a service unchecked: enums are closed lists. */
export function pick(v: unknown, list: readonly string[], fallback?: string): string | undefined {
  return typeof v === 'string' && list.includes(v) ? v : fallback;
}
export const str = (v: unknown, max = 500) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
export const id = (v: unknown) => (typeof v === 'string' && UUID_RE.test(v) ? v : null);
export function need<T>(v: T | null | undefined, what: string): T {
  if (v === undefined || v === null || v === '') throw new BadRequestException(`Missing or invalid ${what}.`);
  return v;
}
export function when(v: unknown): string {
  const t = Date.parse(String(v ?? ''));
  if (Number.isNaN(t)) throw new BadRequestException('Missing or invalid date.');
  return new Date(t).toISOString();
}
/** A calendar date (YYYY-MM-DD) or null; anything else is dropped, never stored as model text. */
export const date = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);
export const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : undefined);

/** Marks the draft invoices the AI made for a ready lead (so a repeat "send me the link" reuses one). */
export const AI_SALES_NOTE = '[ai_sales]';

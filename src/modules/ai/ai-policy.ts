import type { AskDto } from './ai.dto';
import { AGENT_ACTIONS, AgentActionsService } from './agent-actions.service';

/** Who may do what with Raqimo AI: actions per role, questions per plan, models per choice. No I/O. */

const MONEY_ACTIONS = [
  'create_invoice', 'record_expense', 'record_payment', 'create_customer', 'void_invoice', 'edit_invoice', 'send_payment_reminder',
];
const SALES_ACTIONS = [
  'create_customer', 'create_lead', 'update_lead_status', 'qualify_lead', 'create_deal', 'move_deal',
  'schedule_follow_up', 'log_activity', 'complete_follow_up', 'create_task', 'update_task_status', 'add_task_comment', 'reply_to_chat', 'assign_conversation',
];

/** What the agent may prepare for this role. Confirm re-checks it; RLS checks it again. */
export function allowedActions(role: string | null | undefined): string[] {
  switch (role) {
    case 'owner': case 'admin': return [...MONEY_ACTIONS, ...AGENT_ACTIONS];
    case 'accountant': return withBusinessActions(role, [...MONEY_ACTIONS, 'create_task', 'update_task_status', 'add_task_comment', 'create_recurring_invoice', 'set_recurring_invoice_status', 'set_customer_reminders', 'set_budget']);
    case 'sales': return withBusinessActions(role, SALES_ACTIONS);
    case 'staff': return withBusinessActions(role, ['create_task', 'update_task_status', 'add_task_comment', 'adjust_stock']);
    default: return [];
  }
}

/** Adds the business-agent tools this role may use (execute re-checks the role and autonomy server-side). */
function withBusinessActions(role: string, base: readonly string[]): string[] {
  return [...new Set([...base, ...AgentActionsService.agentActionsForRole(role)])];
}

/** The agent model ids behind the chat's menu (must match the agent's AGENT_MODEL / AGENT_FALLBACK_MODEL). */
export const MODEL_IDS: Record<'pro' | 'fast', string> = {
  pro: process.env.AI_MODEL_PRO || 'openai/gpt-oss-120b',
  fast: process.env.AI_MODEL_FAST || 'openai/gpt-oss-20b',
};

export function agentModel(choice?: string): string | undefined {
  return choice === 'pro' || choice === 'fast' ? MODEL_IDS[choice] : undefined;
}

/**
 * The person's chat choices → what the agent gets. Ask mode is read-only: no
 * action tools, so no proposal can be prepared (finishAsk filters by the same list).
 */
export function askOptions(dto: Pick<AskDto, 'model' | 'effort' | 'mode'>, role: string | null) {
  const allowed = dto.mode === 'ask' ? [] : allowedActions(role);
  const model = agentModel(dto.model);
  return { allowed, agentChoice: { ...(model ? { model } : {}), ...(dto.effort ? { effort: dto.effort } : {}) } };
}

/** Daily question allowance per business, by plan — keeps model cost bounded. */
export const DAILY_QUESTIONS: Record<string, number> = { free: 30, pro: 300, business: 1000 };

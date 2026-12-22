import type { SupabaseClient } from '@supabase/supabase-js';
import type { AgentCitation, AgentRun, AgentStep } from './agent.client';

/**
 * /ai/ask v2 contract (docs/ai-agent-contract.md). Every field is real data
 * from the agent run; nothing here is invented for the UI.
 */

export interface AskContext {
  token: string;
  userId: string;
  businessId: string;
  db: SupabaseClient;
  period: unknown;
  currency: string;
  allowed: string[];
  conversationId: string;
  question: string;
  runId: string;
  agentBody: Record<string, unknown> & { language?: 'ar' | 'en' };
}

export interface AskProposal {
  id: string; tool: string; arguments: Record<string, unknown>; summary: string; problems: string[];
  /** Multi-step plan position (advisory, from the agent); the server re-decides autonomy on execute. */
  planId?: string; step?: number; stepCount?: number; autonomy?: string; risk?: string;
}

export interface AskUsage { inputTokens: number; outputTokens: number; totalTokens: number; contextWindow: number; model: string }

export interface AskV2Extras {
  runId: string;
  language: 'ar' | 'en';
  steps: AgentStep[];
  citations: AgentCitation[];
  reasoning: { text: string; durationMs: number } | null;
  suggestions: string[];
  usage: AskUsage;
}

export type AskResponse = AskV2Extras & {
  type: 'answer' | 'proposal';
  answer?: string;
  message?: string;
  requiresConfirmation?: boolean;
  proposals?: AskProposal[];
  period: unknown;
  conversationId: string;
  sources: string[];
};

const SECRET_KEY = /token|business_?id|secret|password|authorization|api_?key|cookie/i;
const KINDS = new Set(['read', 'action', 'answer']);
const STATUSES = new Set(['running', 'done', 'error', 'prepared']);
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : undefined);

/** Defence in depth: the agent already redacts, but nothing secret may reach the browser even if it didn't. */
function scrub(value: unknown, secrets: string[], depth = 0): unknown {
  if (typeof value === 'string') return secrets.some((s) => s && value.includes(s)) ? '[hidden]' : value.slice(0, 300);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (depth >= 3) return undefined;
  if (Array.isArray(value)) return value.slice(0, 10).map((v) => scrub(v, secrets, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value).slice(0, 20)) if (!SECRET_KEY.test(k)) out[k] = scrub(v, secrets, depth + 1);
    return out;
  }
  return undefined;
}

/** A step from the agent, whitelisted to the contract fields and scrubbed of the session token / business id. */
export function safeStep(raw: any, ctx: Pick<AskContext, 'token' | 'businessId'>): AgentStep {
  const secrets = [ctx.token, ctx.businessId];
  const step: AgentStep = {
    id: str(raw?.id, 40) ?? 's?',
    kind: KINDS.has(raw?.kind) ? raw.kind : 'read',
    label: (scrub(str(raw?.label, 200) ?? '', secrets) as string),
    status: STATUSES.has(raw?.status) ? raw.status : 'done',
    startedAt: str(raw?.startedAt, 40) ?? new Date().toISOString(),
    durationMs: Number.isFinite(raw?.durationMs) ? Math.max(0, Math.round(raw.durationMs)) : 0,
  };
  if (typeof raw?.tool === 'string') step.tool = raw.tool.slice(0, 60);
  if (raw?.input && typeof raw.input === 'object') step.input = scrub(raw.input, secrets) as Record<string, unknown>;
  if (typeof raw?.summary === 'string') step.summary = scrub(raw.summary.slice(0, 200), secrets) as string;
  if (raw?.error && typeof raw.error === 'object') {
    step.error = { code: str(raw.error.code, 40) ?? 'error', message: (scrub(str(raw.error.message, 200) ?? '', secrets) as string) };
  }
  return step;
}

/** The v2 fields of an /ai/ask body, from one agent run (an older agent without a trace gives empty lists). */
export function askExtras(ctx: AskContext, run: AgentRun, language: 'ar' | 'en'): AskV2Extras {
  const u = run.usage ?? ({} as AgentRun['usage']);
  const input = Number(u.input_tokens) || 0;
  const output = Number(u.output_tokens) || 0;
  const reasoning = run.reasoning && typeof run.reasoning.text === 'string' && run.reasoning.text.trim()
    ? { text: run.reasoning.text, durationMs: Number(run.reasoning.durationMs) || 0 }
    : null;
  return {
    runId: ctx.runId,
    language,
    steps: (Array.isArray(run.steps) ? run.steps : []).slice(0, 40).map((s) => safeStep(s, ctx)),
    citations: (Array.isArray(run.citations) ? run.citations : []).slice(0, 12)
      .filter((c) => c && typeof c.href === 'string' && c.href.startsWith('/app'))
      .map((c) => ({ id: String(c.id), tool: String(c.tool), title: String(c.title), href: c.href })),
    reasoning,
    suggestions: (Array.isArray(run.suggestions) ? run.suggestions : [])
      .filter((s): s is string => typeof s === 'string' && !!s.trim()).slice(0, 3).map((s) => s.slice(0, 160)),
    usage: {
      inputTokens: input,
      outputTokens: output,
      totalTokens: input + output,
      contextWindow: Number(u.context_window) || 0, // 0 = an older agent did not say
      model: String(u.model ?? ''),
    },
  };
}

import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { aiCost, metaConfig } from '../social/meta';

export interface AgentUsage { model: string; input_tokens: number; output_tokens: number; calls?: number }
export interface AgentRun {
  answer: string;
  proposals: { tool: string; arguments: Record<string, unknown> }[];
  tools_used: string[];
  usage: AgentUsage;
}

/**
 * Client for the Raqimo AI agent (Python · FastAPI, ai-agent/). The agent is
 * the only place that talks to the language model. This backend keeps what
 * must stay here: auth, plan limits, conversation history, pending proposals
 * and their execution (POST /ai/confirm/:id), and usage metering.
 */
@Injectable()
export class AgentClient {
  private readonly log = new Logger('AgentClient');
  constructor(private readonly supabase: SupabaseService) {}

  ready() { const c = metaConfig(); return !!(c.agentUrl && c.agentKey); }

  private async post<T>(path: string, body: unknown, timeoutMs = 45_000): Promise<T> {
    const c = metaConfig();
    if (!c.agentUrl || !c.agentKey) throw new ServiceUnavailableException('Raqimo AI is not connected yet.');
    const res = await fetch(`${c.agentUrl}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-agent-key': c.agentKey },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    }).catch((e) => { this.log.warn(`agent ${path} unreachable: ${(e as Error).name}`); return null; });
    if (!res || !res.ok) {
      this.log.warn(`agent ${path} → ${res?.status ?? 'network'}`);
      throw new ServiceUnavailableException('Raqimo AI is busy right now. Try again in a moment.');
    }
    return res.json() as Promise<T>;
  }

  /** The agent loop: reads Raqimo data as the person, answers, prepares actions. */
  run(body: Record<string, unknown>) { return this.post<AgentRun>('/v1/agent', body); }

  /** One completion for Raqimo's built-in prompts (audit, screen notes, invoice parsing). */
  async complete(messages: { role: string; content: unknown }[], opts: { json?: boolean; maxTokens?: number; vision?: boolean } = {}) {
    const r = await this.post<{ content: string | null; json?: unknown; usage: AgentUsage }>('/v1/complete',
      { messages, json: !!opts.json, max_tokens: opts.maxTokens ?? 900, vision: !!opts.vision }, 30_000);
    return { content: opts.json ? (r.json ? JSON.stringify(r.json) : null) : r.content, usage: r.usage };
  }

  /** Append-only AI metering (shown in Social → Usage & pricing and the Agents Hub). */
  async meter(businessId: string, kind: string, usage: AgentUsage | undefined, ref?: string) {
    if (!usage) return;
    const { error } = await this.supabase.admin().from('usage_events').insert({
      business_id: businessId, source: 'ai', kind, category: usage.model || 'ai', billable: true,
      units: 1, input_tokens: usage.input_tokens ?? 0, output_tokens: usage.output_tokens ?? 0,
      cost_usd: aiCost(usage.input_tokens ?? 0, usage.output_tokens ?? 0), ref_id: ref ?? null,
    });
    if (error) this.log.warn(`meter failed: ${error.code}`);
  }
}

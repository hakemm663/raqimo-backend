import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { aiCost, metaConfig } from '../social/meta';

export interface AgentUsage { model: string; input_tokens: number; output_tokens: number; calls?: number; context_window?: number }

/** One thing the agent did, already in the client contract shape (docs/ai-agent-contract.md). */
export interface AgentStep {
  id: string;
  kind: 'read' | 'action' | 'answer';
  tool?: string;
  label: string;
  status: 'running' | 'done' | 'error' | 'prepared';
  startedAt: string;
  durationMs: number;
  input?: Record<string, unknown>;
  summary?: string;
  error?: { code: string; message: string };
}
export interface AgentCitation { id: string; tool: string; title: string; href: string }

export interface AgentRun {
  answer: string;
  proposals: { tool: string; arguments: Record<string, unknown>; planId?: string; step?: number; stepCount?: number; autonomy?: string; risk?: string }[];
  plan?: unknown;
  memory_updates?: string[];
  tools_used: string[];
  usage: AgentUsage;
  // v2 trace — absent from an older agent deployment, so every field is optional here.
  run_id?: string;
  language?: 'ar' | 'en';
  steps?: AgentStep[];
  citations?: AgentCitation[];
  reasoning?: { text: string; durationMs: number } | null;
  suggestions?: string[];
}

export interface AgentEvent { event: string; data: any }

/** The agent failed or could not be reached; `code` is safe to show, the cause is only logged. */
export class AgentStreamError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** Parse a Server-Sent Events byte stream into { event, data } (data is JSON). */
export async function* parseSse(body: AsyncIterable<Uint8Array>): AsyncGenerator<AgentEvent> {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
    let cut: number;
    while ((cut = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (!data.length) continue; // comment / keep-alive
      try { yield { event, data: JSON.parse(data.join('\n')) }; } catch { /* skip a malformed frame */ }
    }
  }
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

  private async post<T>(path: string, body: unknown, timeoutMs = 45_000, requestId?: string): Promise<T> {
    const c = metaConfig();
    if (!c.agentUrl || !c.agentKey) throw new ServiceUnavailableException('Raqimo AI is not connected yet.');
    const res = await fetch(`${c.agentUrl}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-agent-key': c.agentKey, ...(requestId ? { 'x-request-id': requestId } : {}) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    }).catch((e) => { this.log.warn(`agent ${path} unreachable: ${(e as Error).name}`); return null; });
    if (!res || !res.ok) {
      this.log.warn(`agent ${path} → ${res?.status ?? 'network'}`);
      throw new ServiceUnavailableException('Raqimo AI is busy right now. Try again in a moment.');
    }
    return res.json() as Promise<T>;
  }

  /** The agent loop: reads Raqimo data as the person, answers, prepares actions. */
  run(body: Record<string, unknown>, timeoutMs = 45_000, requestId?: string) {
    return this.post<AgentRun>('/v1/agent', body, timeoutMs, requestId);
  }

  /**
   * The same loop as a stream of events (run, step, reasoning, answer, proposal, done, error).
   * Ends on `done`/`error`; throws AgentStreamError when the agent is unreachable, answers
   * with an error status, stalls past `timeoutMs`, or closes without finishing.
   */
  async *stream(body: Record<string, unknown>, opts: { timeoutMs: number; signal?: AbortSignal; requestId?: string }): AsyncGenerator<AgentEvent> {
    const c = metaConfig();
    if (!c.agentUrl || !c.agentKey) throw new AgentStreamError('ai_unavailable', 'Raqimo AI is not connected yet.');
    const timeout = AbortSignal.timeout(opts.timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await fetch(`${c.agentUrl}/v1/agent/stream`, {
        method: 'POST', signal, body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'x-agent-key': c.agentKey, ...(opts.requestId ? { 'x-request-id': opts.requestId } : {}) },
      });
    } catch (e) {
      this.log.warn(`agent stream unreachable: ${(e as Error).name}`);
      throw this.streamError(e, timeout);
    }
    if (!res.ok || !res.body) {
      this.log.warn(`agent stream → ${res.status}`);
      throw new AgentStreamError('ai_busy', 'Raqimo AI is busy right now. Try again in a moment.');
    }
    let finished = false;
    try {
      for await (const ev of parseSse(res.body as unknown as AsyncIterable<Uint8Array>)) {
        yield ev;
        if (ev.event === 'done' || ev.event === 'error') { finished = true; return; }
      }
    } catch (e) {
      this.log.warn(`agent stream broke: ${(e as Error).name}`);
      throw this.streamError(e, timeout);
    } finally {
      if (!finished) await Promise.resolve().then(() => res.body?.cancel()).catch(() => undefined);
    }
    throw new AgentStreamError('ai_busy', 'Raqimo AI stopped before finishing. Try again in a moment.');
  }

  private streamError(e: unknown, timeout: AbortSignal) {
    return timeout.aborted || (e as Error)?.name === 'TimeoutError'
      ? new AgentStreamError('ai_timeout', 'Raqimo AI took too long to answer. Try again in a moment.')
      : new AgentStreamError('ai_busy', 'Raqimo AI is busy right now. Try again in a moment.');
  }

  /** One completion for Raqimo's built-in prompts (audit, screen notes, invoice parsing). */
  async complete(messages: { role: string; content: unknown }[], opts: { json?: boolean; maxTokens?: number; vision?: boolean } = {}) {
    const r = await this.post<{ content: string | null; json?: unknown; usage: AgentUsage }>('/v1/complete',
      { messages, json: !!opts.json, max_tokens: opts.maxTokens ?? 900, vision: !!opts.vision }, 30_000);
    return { content: opts.json ? (r.json ? JSON.stringify(r.json) : null) : r.content, usage: r.usage };
  }

  /** Append-only AI metering (shown in Social → Usage & pricing and the Agents Hub). */
  async meter(businessId: string, kind: string, usage: AgentUsage | undefined, ref?: string) {
    if (!usage) return;
    // Bounded: metering must never hold up (or hang) an answer the person is waiting for.
    const insert = this.supabase.admin().from('usage_events').insert({
      business_id: businessId, source: 'ai', kind, category: usage.model || 'ai', billable: true,
      units: 1, input_tokens: usage.input_tokens ?? 0, output_tokens: usage.output_tokens ?? 0,
      cost_usd: aiCost(usage.input_tokens ?? 0, usage.output_tokens ?? 0), ref_id: ref ?? null,
    }).then((r) => r.error, (e: Error) => ({ code: e.name }));
    const error = await Promise.race([insert, new Promise<{ code: string }>((r) => setTimeout(() => r({ code: 'timeout' }), 8_000).unref?.())]);
    if (error) this.log.warn(`meter failed: ${error.code}`);
  }
}

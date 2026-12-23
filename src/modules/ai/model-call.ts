import type { AgentClient } from './agent.client';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: ModelToolCall[];
}

export interface ModelToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** One model completion, run by the Raqimo agent service (JSON is repaired/retried there). */
export async function completeWithModel(
  agent: AgentClient,
  messages: ChatMessage[],
  opts: { json?: boolean; maxTokens?: number; meter?: { businessId: string; kind: string } },
): Promise<{ content: string | null; toolCalls: ModelToolCall[] }> {
  const r = await agent.complete(messages.map((m) => ({ role: m.role, content: String(m.content ?? '') })),
    { json: opts.json, maxTokens: opts.maxTokens });
  if (opts.meter) await agent.meter(opts.meter.businessId, opts.meter.kind, r.usage);
  return { content: r.content, toolCalls: [] };
}

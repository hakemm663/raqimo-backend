import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { SupabaseService } from '../../supabase/supabase.service';
import { dbError } from '../../common/db/db-error';
import type { ChatMessage } from './model-call';

/** Every database call on the ask path is bounded, so nothing waits forever. */
export const ASK_DB_TIMEOUT_MS = 10_000;

/** What Raqimo AI remembers: conversations, their messages, and facts the owner asked it to keep. */
@Injectable()
export class ConversationStore {
  private readonly logger = new Logger(ConversationStore.name);
  constructor(private readonly supabase: SupabaseService) {}

  async getOrCreateConversation(
    token: string,
    businessId: string,
    userId: string,
    conversationId?: string,
    firstQuestion?: string,
  ): Promise<{ id: string; history: ChatMessage[] }> {
    // RLS-scoped: the owner reads/writes their own business's conversations.
    const admin = this.supabase.forUser(token, { timeoutMs: ASK_DB_TIMEOUT_MS });

    if (conversationId) {
      const { data: conv } = await admin
        .from('ai_conversations')
        .select('id')
        .eq('id', conversationId)
        .eq('business_id', businessId)
        .eq('user_id', userId)
        .maybeSingle();

      if (conv) {
        const { data: msgs } = await admin
          .from('ai_messages')
          .select('role, content, tool_calls, tool_call_id')
          .eq('conversation_id', conversationId)
          .eq('business_id', businessId)
          .order('created_at', { ascending: false })
          .limit(40); // the newest 40, so a long thread still gives the agent its latest turns

        const history = (msgs ?? []).reverse().map<ChatMessage>((m: any) => ({
          role: m.role,
          content: m.content,
          ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}),
          ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
        }));
        return { id: conv.id, history };
      }
    }

    // Create new conversation
    const { data: newConv, error } = await admin
      .from('ai_conversations')
      .insert({ business_id: businessId, user_id: userId, title: ConversationStore.titleFrom(firstQuestion) })
      .select('id')
      .single();

    if (error) throw dbError(error);
    return { id: newConv.id, history: [] };
  }

  /**
   * The caller's most recent conversation in this business (last 24h), so the
   * chat survives a page reload or switching between web and mobile. Only the
   * user/assistant text turns are returned — tool plumbing stays internal.
   */
  async latestConversation(token: string, userId: string, businessId: string) {
    const db = this.supabase.forUser(token);
    const { data: conv, error } = await db.from('ai_conversations')
      .select('id, created_at')
      .eq('business_id', businessId).eq('user_id', userId)
      .gte('created_at', new Date(Date.now() - 24 * 3600_000).toISOString())
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (error) throw dbError(error);
    if (!conv) return { conversationId: null, messages: [] };
    const { data: msgs, error: mErr } = await db.from('ai_messages')
      .select('id, role, content, created_at')
      .eq('conversation_id', conv.id).eq('business_id', businessId)
      .in('role', ['user', 'assistant']).not('content', 'is', null)
      .order('created_at', { ascending: false }).limit(50);
    if (mErr) throw dbError(mErr);
    return {
      conversationId: conv.id,
      messages: (msgs ?? []).reverse().map((m: any) => ({ id: m.id, role: m.role, content: m.content, createdAt: m.created_at })),
    };
  }

  async appendMessage(token: string, conversationId: string, businessId: string, msg: {
    role: string; content: string | null; tool_calls?: any; tool_call_id?: string;
  }) {
    await this.supabase.forUser(token, { timeoutMs: ASK_DB_TIMEOUT_MS })
      .from('ai_messages')
      .insert({
        conversation_id: conversationId,
        business_id: businessId,
        role: msg.role,
        content: msg.content,
        tool_calls: msg.tool_calls ?? null,
        tool_call_id: msg.tool_call_id ?? null,
      });
    // Keeps the history list ordered by last activity. Best effort: a failure here never fails the ask.
    if (msg.role === 'user' || msg.role === 'assistant') {
      try {
        await this.supabase.forUser(token, { timeoutMs: ASK_DB_TIMEOUT_MS })
          .from('ai_conversations').update({ updated_at: new Date().toISOString() })
          .eq('id', conversationId).eq('business_id', businessId);
      } catch { /* ordering only */ }
    }
  }

  /** A conversation title from its first question: one line, at most 80 characters. */
  static titleFrom(question?: string | null): string | null {
    const line = (question ?? '').replace(/\s+/g, ' ').trim();
    if (!line) return null;
    return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
  }

  /**
   * The caller's conversations in this business, newest activity first (RLS-scoped to the caller).
   * Old rows without a title get one from their first question.
   */
  async listConversations(token: string, userId: string, businessId: string, opts: { limit?: number; q?: string } = {}) {
    const db = this.supabase.forUser(token);
    let query = db.from('ai_conversations')
      .select('id, title, created_at, updated_at')
      .eq('business_id', businessId).eq('user_id', userId)
      .order('updated_at', { ascending: false, nullsFirst: false })
      .limit(Math.min(opts.limit ?? 50, 100));
    const q = opts.q?.trim();
    if (q) query = query.ilike('title', `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
    const { data, error } = await query;
    if (error) throw dbError(error);
    const rows = data ?? [];
    const untitled = rows.filter((r: any) => !r.title).map((r: any) => r.id);
    const firstQ = new Map<string, string>();
    if (untitled.length) {
      const { data: msgs } = await db.from('ai_messages')
        .select('conversation_id, content, created_at')
        .in('conversation_id', untitled).eq('business_id', businessId).eq('role', 'user')
        .order('created_at', { ascending: true });
      for (const m of msgs ?? []) if (!firstQ.has((m as any).conversation_id)) firstQ.set((m as any).conversation_id, (m as any).content);
    }
    return {
      conversations: rows
        .map((r: any) => ({
          id: r.id,
          title: r.title ?? ConversationStore.titleFrom(firstQ.get(r.id)),
          createdAt: r.created_at,
          updatedAt: r.updated_at ?? r.created_at,
        }))
        // A conversation with no title and no question is an empty shell (created by a failed first ask): hide it.
        .filter((c) => c.title),
    };
  }

  /** One conversation's text turns (user + assistant), oldest first. 404 when it is not the caller's. */
  async getConversation(token: string, userId: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const { data: conv, error } = await db.from('ai_conversations')
      .select('id, title').eq('id', id).eq('business_id', businessId).eq('user_id', userId).maybeSingle();
    if (error) throw dbError(error);
    if (!conv) throw new NotFoundException('Conversation not found');
    const { data: msgs, error: mErr } = await db.from('ai_messages')
      .select('id, role, content, created_at')
      .eq('conversation_id', id).eq('business_id', businessId)
      .in('role', ['user', 'assistant']).not('content', 'is', null)
      .order('created_at', { ascending: false }).limit(200);
    if (mErr) throw dbError(mErr);
    const messages = (msgs ?? []).reverse().map((m: any) => ({ id: m.id, role: m.role, content: m.content, createdAt: m.created_at }));
    return { conversationId: conv.id, title: conv.title ?? ConversationStore.titleFrom(messages.find((m) => m.role === 'user')?.content), messages };
  }

  async renameConversation(token: string, userId: string, businessId: string, id: string, title: string) {
    const clean = ConversationStore.titleFrom(title);
    if (!clean) throw new BadRequestException('Title is empty');
    const { data, error } = await this.supabase.forUser(token).from('ai_conversations')
      .update({ title: clean }).eq('id', id).eq('business_id', businessId).eq('user_id', userId)
      .select('id, title').maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Conversation not found');
    return { id: data.id, title: data.title };
  }

  /** Deletes a conversation and (ON DELETE CASCADE) its messages. */
  async deleteConversation(token: string, userId: string, businessId: string, id: string) {
    const { data, error } = await this.supabase.forUser(token).from('ai_conversations')
      .delete().eq('id', id).eq('business_id', businessId).eq('user_id', userId)
      .select('id').maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Conversation not found');
    return { id: data.id, deleted: true };
  }

  /** Newest facts first, at most 20, each ≤ 200 chars (the agent's limits). Never fails the ask. */
  async loadMemory(db: ReturnType<SupabaseService['forUser']>, businessId: string): Promise<string[]> {
    const { data, error } = await db.from('agent_memories').select('value')
      .eq('business_id', businessId).eq('scope', 'business')
      .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)
      .order('updated_at', { ascending: false }).limit(20);
    if (error) { this.logger.warn(`agent memory read failed: ${error.code ?? error.message}`); return []; }
    return (data ?? []).map((r: any) => String(r.value ?? '').slice(0, 200)).filter(Boolean);
  }

  /** Saves "remember that …" facts the agent returned (owner/admin only via RLS). Same fact → same key → upsert. */
  async saveMemory(db: ReturnType<SupabaseService['forUser']>, businessId: string, facts: unknown) {
    if (!Array.isArray(facts) || !facts.length) return;
    const rows = facts.filter((f): f is string => typeof f === 'string' && !!f.trim()).slice(0, 5).map((f) => {
      const value = f.trim().slice(0, 200);
      const key = 'fact_' + createHash('sha256').update(value.toLowerCase()).digest('hex').slice(0, 24);
      return { business_id: businessId, scope: 'business', key, value, source: 'owner', confidence: 0.9 };
    });
    if (!rows.length) return;
    // The unique index is on an expression (coalesce(subject_id, …)), which PostgREST upsert can't target,
    // so insert only keys not already stored. A racing duplicate fails on the index (23505) and is ignored.
    const { data: have } = await db.from('agent_memories').select('key')
      .eq('business_id', businessId).eq('scope', 'business').in('key', rows.map((r) => r.key));
    const known = new Set((have ?? []).map((r: any) => r.key));
    const fresh = rows.filter((r) => !known.has(r.key));
    if (!fresh.length) return;
    const { error } = await db.from('agent_memories').insert(fresh);
    if (error && error.code !== '23505') this.logger.warn(`agent memory save failed: ${error.code ?? error.message}`);
  }
}

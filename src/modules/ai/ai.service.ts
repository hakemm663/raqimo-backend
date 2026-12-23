import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InvoiceWhatsAppService } from '../invoices/invoice-whatsapp.service';
import { SupabaseService } from '../../supabase/supabase.service';
import { ReportsService } from '../reports/reports.service';
import { InsightsService } from './insights/insights.service';
import { loadEnv } from '../../config/env';
import { AskDto, ListAiHistoryDto, ParseInvoiceDto, WhatsAppReminderDto } from './ai.dto';
import { dbError } from '../../common/db/db-error';
import { replyLanguage } from '../../common/language';
import { addDays, businessToday } from '../../common/time/business-date';
import { AuditService } from '../../common/audit/audit.service';
import { InvoicesService } from '../invoices/invoices.service';
import { PaymentsService } from '../payments/payments.service';
import { PAYMENT_METHODS, type PaymentMethod } from '../payments/payments.dto';
import { CustomersService } from '../customers/customers.service';
import { createHash, randomUUID } from 'node:crypto';
import { AgentClient, AgentStreamError, type AgentRun } from './agent.client';
import { allowedAction, assessHealth, contradicts, type Reason, type Verdict } from './audit-verdict';
import { askExtras, safeStep, type AskContext, type AskProposal, type AskResponse } from './ask-contract';
import { AgentActionsService, AGENT_ACTIONS } from './agent-actions.service';

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: GroqToolCall[];
}

interface GroqToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/**
 * The CFO AI agent.
 *
 * Core rules (both exist because this handles other people's money):
 *  1. Every number the model states is computed by Postgres — never by the model.
 *  2. Write tools (create_invoice, record_expense, record_payment) produce proposals
 *     stored in ai_tool_calls with status='pending'. Nothing writes until the user
 *     calls POST /ai/confirm/:id.
 *
 * Conversations are persisted in ai_conversations + ai_messages so the
 * accountant has memory across sessions — you can reference "that invoice we
 * discussed last week" and it will know what you mean.
 */
@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);
  private readonly env = loadEnv();

  constructor(
    private readonly supabase: SupabaseService,
    private readonly reports: ReportsService,
    private readonly insights: InsightsService,
    private readonly invoices: InvoicesService,
    private readonly payments: PaymentsService,
    private readonly audit: AuditService,
    private readonly customers: CustomersService,
    private readonly agent: AgentClient,
    private readonly actions: AgentActionsService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  /** Raqimo AI runs in the Python agent service (ai-agent/); this backend gates, stores and executes. */
  get enabled(): boolean { return this.agent.ready(); }

  private static readonly MONEY_ACTIONS = [
    'create_invoice', 'record_expense', 'record_payment', 'create_customer', 'void_invoice', 'edit_invoice', 'send_payment_reminder',
  ];
  private static readonly SALES_ACTIONS = [
    'create_customer', 'create_lead', 'update_lead_status', 'qualify_lead', 'create_deal', 'move_deal',
    'schedule_follow_up', 'log_activity', 'complete_follow_up', 'create_task', 'update_task_status', 'add_task_comment', 'reply_to_chat', 'assign_conversation',
  ];

  /** What the agent may prepare for this role. Confirm re-checks it; RLS checks it again. */
  static allowedActions(role: string | null | undefined): string[] {
    switch (role) {
      case 'owner': case 'admin': return [...AiService.MONEY_ACTIONS, ...AGENT_ACTIONS];
      case 'accountant': return AiService.withBusinessActions(role, [...AiService.MONEY_ACTIONS, 'create_task', 'update_task_status', 'add_task_comment', 'create_recurring_invoice', 'set_recurring_invoice_status', 'set_customer_reminders', 'set_budget']);
      case 'sales': return AiService.withBusinessActions(role, AiService.SALES_ACTIONS);
      case 'staff': return AiService.withBusinessActions(role, ['create_task', 'update_task_status', 'add_task_comment', 'adjust_stock']);
      default: return [];
    }
  }

  /** Adds the business-agent tools this role may use (execute re-checks the role and autonomy server-side). */
  private static withBusinessActions(role: string, base: readonly string[]): string[] {
    return [...new Set([...base, ...AgentActionsService.agentActionsForRole(role)])];
  }

  /** Newest facts first, at most 20, each ≤ 200 chars (the agent's limits). Never fails the ask. */
  private async loadMemory(db: ReturnType<SupabaseService['forUser']>, businessId: string): Promise<string[]> {
    const { data, error } = await db.from('agent_memories').select('value')
      .eq('business_id', businessId).eq('scope', 'business')
      .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)
      .order('updated_at', { ascending: false }).limit(20);
    if (error) { this.logger.warn(`agent memory read failed: ${error.code ?? error.message}`); return []; }
    return (data ?? []).map((r: any) => String(r.value ?? '').slice(0, 200)).filter(Boolean);
  }

  /** Saves "remember that …" facts the agent returned (owner/admin only via RLS). Same fact → same key → upsert. */
  private async saveMemory(db: ReturnType<SupabaseService['forUser']>, businessId: string, facts: unknown) {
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

  private async memberRole(db: ReturnType<SupabaseService['forUser']>, businessId: string, userId: string) {
    const { data } = await db.from('business_members').select('role').eq('business_id', businessId).eq('user_id', userId).maybeSingle();
    return (data?.role as string | undefined) ?? null;
  }

  // ── Model call (via the agent) ─────────────────────────────────────────────────────────────

  /** One model completion, run by the Raqimo agent service (JSON is repaired/retried there). */
  private async groqChat(
    messages: ChatMessage[],
    opts: { json?: boolean; maxTokens?: number; meter?: { businessId: string; kind: string } },
  ): Promise<{ content: string | null; toolCalls: GroqToolCall[] }> {
    const r = await this.agent.complete(messages.map((m) => ({ role: m.role, content: String(m.content ?? '') })),
      { json: opts.json, maxTokens: opts.maxTokens });
    if (opts.meter) await this.agent.meter(opts.meter.businessId, opts.meter.kind, r.usage);
    return { content: r.content, toolCalls: [] };
  }

  // ── Conversation persistence ───────────────────────────────────────────────

  private async getOrCreateConversation(
    token: string,
    businessId: string,
    userId: string,
    conversationId?: string,
    firstQuestion?: string,
  ): Promise<{ id: string; history: ChatMessage[] }> {
    // RLS-scoped: the owner reads/writes their own business's conversations.
    const admin = this.supabase.forUser(token, { timeoutMs: AiService.ASK_DB_TIMEOUT_MS });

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
      .insert({ business_id: businessId, user_id: userId, title: AiService.titleFrom(firstQuestion) })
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

  private async appendMessage(token: string, conversationId: string, businessId: string, msg: {
    role: string; content: string | null; tool_calls?: any; tool_call_id?: string;
  }) {
    await this.supabase.forUser(token, { timeoutMs: AiService.ASK_DB_TIMEOUT_MS })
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
        await this.supabase.forUser(token, { timeoutMs: AiService.ASK_DB_TIMEOUT_MS })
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
          title: r.title ?? AiService.titleFrom(firstQ.get(r.id)),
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
    return { conversationId: conv.id, title: conv.title ?? AiService.titleFrom(messages.find((m) => m.role === 'user')?.content), messages };
  }

  async renameConversation(token: string, userId: string, businessId: string, id: string, title: string) {
    const clean = AiService.titleFrom(title);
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

  // ── Ask (main chat endpoint) ───────────────────────────────────────────────

  /** Daily question allowance per business, by plan — keeps model cost bounded. */
  private static readonly DAILY_QUESTIONS: Record<string, number> = { free: 30, pro: 300, business: 1000 };

  private async assertWithinDailyAllowance(db: ReturnType<SupabaseService['forUser']>, businessId: string) {
    const [{ data: plan }, { count }] = await Promise.all([
      db.rpc('effective_plan', { p_business_id: businessId }),
      db.from('ai_messages').select('id', { count: 'exact', head: true })
        .eq('business_id', businessId).eq('role', 'user')
        .gte('created_at', new Date(Date.now() - 24 * 3600_000).toISOString()),
    ]);
    const limit = AiService.DAILY_QUESTIONS[(plan as string) ?? 'free'] ?? AiService.DAILY_QUESTIONS.free;
    if ((count ?? 0) >= limit) {
      throw new HttpException({
        message: `You've reached today's limit of ${limit} Raqimo AI questions for your plan. It refreshes over the next 24 hours.`,
        error: 'ai_daily_limit',
      }, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  /** Seconds the agent may spend on one run. Non-stream stays under the web client's 30 s request timeout. */
  /** The agent model ids behind the chat's menu (must match the agent's AGENT_MODEL / AGENT_FALLBACK_MODEL). */
  static readonly MODEL_IDS: Record<'pro' | 'fast', string> = {
    pro: process.env.AI_MODEL_PRO || 'openai/gpt-oss-120b',
    fast: process.env.AI_MODEL_FAST || 'openai/gpt-oss-20b',
  };

  static agentModel(choice?: string): string | undefined {
    return choice === 'pro' || choice === 'fast' ? AiService.MODEL_IDS[choice] : undefined;
  }

  /**
   * The person's chat choices → what the agent gets. Ask mode is read-only: no
   * action tools, so no proposal can be prepared (finishAsk filters by the same list).
   */
  static askOptions(dto: Pick<AskDto, 'model' | 'effort' | 'mode'>, role: string | null) {
    const allowed = dto.mode === 'ask' ? [] : AiService.allowedActions(role);
    const model = AiService.agentModel(dto.model);
    return { allowed, agentChoice: { ...(model ? { model } : {}), ...(dto.effort ? { effort: dto.effort } : {}) } };
  }

  private static readonly ASK_DEADLINE_S = Number(process.env.AI_ASK_DEADLINE_S) || 24;
  private static readonly STREAM_DEADLINE_S = Number(process.env.AI_STREAM_DEADLINE_S) || 55;
  /** Every database call on the ask path is bounded, so nothing waits forever. */
  private static readonly ASK_DB_TIMEOUT_MS = 10_000;

  /**
   * Everything before the model runs: plan allowance, role, conversation, the
   * person's question saved. Throws the normal HTTP errors (429 daily limit,
   * 503 not connected) — for the stream these happen before any byte is sent.
   */
  async beginAsk(token: string, userId: string, businessId: string, dto: AskDto): Promise<AskContext> {
    if (!this.enabled) throw new ServiceUnavailableException('Raqimo AI is not available right now.');
    const period = ReportsService.defaultPeriod(dto.from, dto.to);
    const db = this.supabase.forUser(token, { timeoutMs: AiService.ASK_DB_TIMEOUT_MS });
    await this.assertWithinDailyAllowance(db, businessId);
    const [{ data: business }, role] = await Promise.all([
      db.from('businesses').select('name, default_currency').eq('id', businessId).maybeSingle(),
      this.memberRole(db, businessId, userId),
    ]);
    const currency = business?.default_currency ?? 'EGP';
    const { allowed, agentChoice } = AiService.askOptions(dto, role);
    // Facts the owner taught Raqimo (agent_memories, RLS: owner/admin only — others get none).
    const memory = role === 'owner' || role === 'admin' ? await this.loadMemory(db, businessId) : [];

    const { id: conversationId, history: persistedHistory } = await this.getOrCreateConversation(
      token, businessId, userId, dto.conversationId, dto.question,
    );
    const recentHistory: ChatMessage[] = persistedHistory.length
      ? persistedHistory.filter((m) => m.role === 'user' || m.role === 'assistant').slice(-12)
      : (dto.history ?? []).slice(-6).map((m) => ({ role: m.role as any, content: m.content.slice(0, 2000) }));

    const question = dto.question.slice(0, 2000);
    await this.appendMessage(token, conversationId, businessId, { role: 'user', content: question });

    const runId = randomUUID();
    // The agent reads Raqimo through the API as this person (RLS applies) and
    // returns an answer plus any actions it prepared. Nothing is written here.
    const agentBody = {
      question,
      history: recentHistory.map((m) => ({ role: m.role, content: String(m.content ?? '').slice(0, 4000) })),
      business: { name: business?.name ?? 'My business', currency },
      business_id: businessId,
      token,
      role: role ?? 'viewer',
      today: businessToday(),
      allowed_actions: allowed,
      language: replyLanguage(question, dto.locale),
      run_id: runId,
      ...(memory.length ? { memory } : {}),
      ...(dto.section ? { page: dto.section } : {}),
      ...agentChoice,
    };
    return { token, userId, businessId, db, period, currency, allowed, conversationId, question, runId, agentBody };
  }

  /** After the model: meter, turn proposals into pending ai_tool_calls, save the reply, build the v2 body. */
  async finishAsk(ctx: AskContext, run: AgentRun): Promise<AskResponse> {
    const { token, userId, businessId, db, currency, allowed, conversationId, period } = ctx;
    await this.agent.meter(businessId, 'ai_ask', run.usage, conversationId);
    const lang: 'ar' | 'en' = run.language === 'ar' || run.language === 'en'
      ? run.language : (/[\u0600-\u06FF]/.test(ctx.question) ? 'ar' : 'en');
    const isAr = lang === 'ar';

    await this.saveMemory(db, businessId, run.memory_updates);
    const proposals: AskProposal[] = [];
    for (const p of (run.proposals ?? []).slice(0, 3)) {
      if (!allowed.includes(p.tool)) continue;
      const args = (p.arguments && typeof p.arguments === 'object' ? p.arguments : {}) as Record<string, unknown>;
      const prepared = this.actions.isAgentAction(p.tool)
        ? await this.actions.prepare(token, businessId, p.tool, args, isAr)
        : await this.prepareProposal(db, businessId, p.tool, args, currency, isAr);
      const { data, error } = await db.from('ai_tool_calls').insert({
        business_id: businessId,
        user_id: userId,
        tool_name: p.tool,
        arguments: prepared.arguments,
        status: 'pending',
        expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
      }).select('id').single();
      if (error) throw dbError(error);
      const planMeta = {
        ...(typeof p.planId === 'string' ? { planId: p.planId.slice(0, 64) } : {}),
        ...(Number.isInteger(p.step) ? { step: p.step } : {}),
        ...(Number.isInteger(p.stepCount) ? { stepCount: p.stepCount } : {}),
        ...(typeof p.autonomy === 'string' ? { autonomy: p.autonomy.slice(0, 16) } : {}),
        ...(typeof p.risk === 'string' ? { risk: p.risk.slice(0, 16) } : {}),
      };
      // The server's own autonomy/risk (in `prepared`) must win over the agent's advisory values.
      proposals.push({ id: data.id, tool: p.tool, ...planMeta, ...prepared });
    }

    const v2 = askExtras(ctx, run, lang);
    if (!proposals.length) {
      const answer = (run.answer ?? '').trim() ||
        (isAr ? 'لم أتمكن من الإجابة الآن. حاول إعادة صياغة سؤالك.' : "I couldn't answer that just now. Try rephrasing your question.");
      await this.appendMessage(token, conversationId, businessId, { role: 'assistant', content: answer });
      return { type: 'answer', answer, period, conversationId, sources: run.tools_used ?? [], ...v2 };
    }

    const proposalText = (run.answer ?? '').trim() || (isAr
      ? 'جهّزت لك التالي للمراجعة. اضغط تأكيد للتنفيذ أو إلغاء.'
      : "I've prepared this for your review. Tap Confirm to run it, or Cancel.");
    await this.appendMessage(token, conversationId, businessId, {
      role: 'assistant',
      content: `${proposalText}\n${proposals.map((p) => `• ${p.summary}`).join('\n')}`,
    });
    return { type: 'proposal', requiresConfirmation: true, message: proposalText, proposals, period, conversationId, sources: run.tools_used ?? [], ...v2 };
  }

  async ask(token: string, userId: string, businessId: string, dto: AskDto, requestId?: string) {
    const ctx = await this.beginAsk(token, userId, businessId, dto);
    const deadline = AiService.ASK_DEADLINE_S;
    // The agent stops itself at `deadline`; the HTTP timeout is only the backstop.
    const run = await this.agent.run({ ...ctx.agentBody, deadline_s: deadline }, (deadline + 6) * 1000, requestId);
    return this.finishAsk(ctx, run);
  }

  /**
   * The streaming ask: forwards the agent's run/step/reasoning/answer events as
   * they happen, then prepares proposals exactly like ask() and sends each as a
   * `proposal` event, then `done` with the full /ai/ask body. Any failure after
   * the stream started becomes one user-safe `error` event (code + requestId).
   * Never executes an action — that stays POST /ai/confirm/:id.
   */
  async streamAsk(ctx: AskContext, send: (event: string, data: unknown) => void, opts: { signal?: AbortSignal; requestId?: string } = {}) {
    const deadline = AiService.STREAM_DEADLINE_S;
    const lang = (ctx.agentBody.language ?? (/[\u0600-\u06FF]/.test(ctx.question) ? 'ar' : 'en')) as 'ar' | 'en';
    const fail = (code: string) => {
      const [en, ar] = AiService.STREAM_ERRORS[code] ?? AiService.STREAM_ERRORS.ai_busy;
      send('error', { code, message: lang === 'ar' ? ar : en, requestId: opts.requestId ?? null });
    };
    try {
      for await (const { event, data } of this.agent.stream({ ...ctx.agentBody, deadline_s: deadline },
        { timeoutMs: (deadline + 10) * 1000, signal: opts.signal, requestId: opts.requestId })) {
        if (opts.signal?.aborted) return;
        switch (event) {
          case 'run': send('run', { runId: ctx.runId, language: data?.language === 'ar' ? 'ar' : 'en' }); break;
          case 'step': send('step', safeStep(data, ctx)); break;
          case 'reasoning': if (typeof data?.text === 'string') send('reasoning', { text: data.text }); break;
          case 'answer': if (typeof data?.delta === 'string') send('answer', { delta: data.delta }); break;
          case 'plan': if (data && typeof data === 'object') send('plan', data); break;
          case 'proposal': break; // the agent's raw proposal; the prepared one (with its id) is sent below
          case 'error': {
            this.logger.warn(`[${opts.requestId}] agent stream error ${String(data?.code)}`);
            return fail(AiService.STREAM_ERRORS[String(data?.code)] ? String(data.code) : 'ai_busy');
          }
          case 'done': {
            const body = await this.finishAsk(ctx, data as AgentRun);
            for (const p of body.proposals ?? []) send('proposal', p);
            send('done', body);
            return;
          }
        }
      }
    } catch (e) {
      if (opts.signal?.aborted) return; // the person closed the chat
      if (e instanceof AgentStreamError) return fail(e.code);
      this.logger.error(`[${opts.requestId}] ai stream failed`, e instanceof Error ? e.stack : String(e));
      return fail('internal_error');
    }
  }

  private static readonly STREAM_ERRORS: Record<string, [string, string]> = {
    ai_busy: ['Raqimo AI is busy right now. Try again in a moment.', 'رقيمو AI مشغول الآن. حاول مرة أخرى بعد قليل.'],
    ai_unavailable: ["Raqimo AI isn't available right now.", 'رقيمو AI غير متاح الآن.'],
    ai_timeout: ['Raqimo AI took too long to answer. Try again in a moment.', 'استغرق رقيمو AI وقتًا طويلًا. حاول مرة أخرى بعد قليل.'],
    agent_error: ['Raqimo AI is busy right now. Try again in a moment.', 'رقيمو AI مشغول الآن. حاول مرة أخرى بعد قليل.'],
    internal_error: ['Something went wrong on our side. Please try again in a moment.', 'حدث خطأ من جهتنا. حاول مرة أخرى بعد قليل.'],
  };

  /** Agents Hub: what Raqimo AI can do for this person, how much they used, and what it did. */
  async hub(token: string, userId: string, businessId: string) {
    const db = this.supabase.forUser(token);
    const today = businessToday();
    const monthStart = `${today.slice(0, 7)}-01`;
    const [{ data: plan }, { count }, role, { data: recent }, { data: monthRows }] = await Promise.all([
      db.rpc('effective_plan', { p_business_id: businessId }),
      db.from('ai_messages').select('id', { count: 'exact', head: true })
        .eq('business_id', businessId).eq('role', 'user')
        .gte('created_at', new Date(Date.now() - 24 * 3600_000).toISOString()),
      this.memberRole(db, businessId, userId),
      db.from('ai_tool_calls').select('id, tool_name, status, created_at, executed_at, arguments')
        .eq('business_id', businessId).order('created_at', { ascending: false }).limit(15),
      db.from('ai_tool_calls').select('status').eq('business_id', businessId).gte('created_at', `${monthStart}T00:00:00+02:00`),
    ]);
    const limit = AiService.DAILY_QUESTIONS[(plan as string) ?? 'free'] ?? AiService.DAILY_QUESTIONS.free;
    // Cost is visible to the people who see billing (owner/admin/accountant).
    let month: { totalUsd: number; questions: number; inputTokens: number; outputTokens: number } | null = null;
    if (['owner', 'admin', 'accountant'].includes(role ?? '')) {
      const { data: u } = await db.rpc('usage_summary', { p_business_id: businessId, p_from: monthStart, p_to: today });
      const ai = ((u as any)?.rows ?? []).filter((r: any) => r.source === 'ai');
      month = {
        totalUsd: Math.round(ai.reduce((n: number, r: any) => n + Number(r.costUsd ?? 0), 0) * 10_000) / 10_000,
        questions: ai.reduce((n: number, r: any) => n + Number(r.count ?? 0), 0),
        inputTokens: ai.reduce((n: number, r: any) => n + Number(r.inputTokens ?? 0), 0),
        outputTokens: ai.reduce((n: number, r: any) => n + Number(r.outputTokens ?? 0), 0),
      };
    }
    const by = (st: string) => (monthRows ?? []).filter((r: any) => r.status === st).length;
    return {
      connected: this.enabled,
      plan: (plan as string) ?? 'free',
      role,
      allowance: { limit, usedToday: count ?? 0, remainingToday: Math.max(0, limit - (count ?? 0)) },
      month,
      actionsThisMonth: { executed: by('executed'), rejected: by('rejected'), failed: by('failed'), pending: by('pending') },
      allowedActions: AiService.allowedActions(role),
      recent: (recent ?? []).map((r: any) => ({ id: r.id, tool: r.tool_name, status: r.status, createdAt: r.created_at, executedAt: r.executed_at })),
    };
  }

  async listHistory(token: string, businessId: string, dto: ListAiHistoryDto) {
    const db = this.supabase.forUser(token);
    const page = dto.page ?? 1;
    const limit = Math.min(dto.limit ?? 20, 100);
    const from = (page - 1) * limit;

    let q = db.from('ai_tool_calls')
      .select('id, tool_name, status, arguments, created_at, executed_at, expires_at', { count: 'exact' })
      .eq('business_id', businessId)
      .order('created_at', { ascending: false });

    if (dto.status) q = q.eq('status', dto.status);
    if (dto.tool) q = q.eq('tool_name', dto.tool);

    const { data, error, count } = await q.range(from, from + limit - 1);
    if (error) throw dbError(error);

    return {
      total: count ?? 0,
      page,
      limit,
      items: (data ?? []).map((r: any) => ({
        id: r.id,
        tool: r.tool_name,
        status: r.status,
        arguments: r.arguments,
        // Server-written card text (owner cards from lead chats); never model text.
        summary: typeof r.arguments?._summary === 'string' ? r.arguments._summary.slice(0, 300) : null,
        createdAt: r.created_at,
        executedAt: r.executed_at,
        expiresAt: r.expires_at,
      })),
    };
  }

  /**
   * Normalises what the model proposed into exactly what will be executed, and
   * lists anything that would stop it (so the UI can say so before Confirm).
   * The same rules are enforced again on confirm and by the database.
   */
  private async prepareProposal(
    db: ReturnType<SupabaseService['forUser']>,
    businessId: string,
    tool: string,
    raw: Record<string, unknown>,
    currency: string,
    ar = false,
  ): Promise<{ arguments: Record<string, unknown>; summary: string; problems: string[] }> {
    // Dispatch new tools to dedicated helpers (each returns early).
    if (tool === 'create_customer')       return this.prepareCreateCustomer(db, businessId, raw, ar);
    if (tool === 'void_invoice')           return this.prepareVoidInvoice(db, businessId, raw, ar);
    if (tool === 'edit_invoice')           return this.prepareEditInvoice(db, businessId, raw, ar);
    if (tool === 'send_payment_reminder')  return this.prepareSendPaymentReminder(db, businessId, raw, ar);

    // Problems and the summary are shown to the owner as-is, in their language.
    const t = (en: string, arText: string) => (ar ? arText : en);
    const problems: string[] = [];
    const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
    const date = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);

    if (tool === 'create_invoice') {
      const items = (Array.isArray(raw.items) ? raw.items : []).slice(0, 50).map((i: any) => ({
        description: String(i?.description ?? '').trim().slice(0, 300),
        quantity: Number.isFinite(num(i?.quantity)) && num(i?.quantity) > 0 ? num(i?.quantity) : 1,
        unit_price: Number.isFinite(num(i?.unit_price)) && num(i?.unit_price) >= 0 ? num(i?.unit_price) : null,
      })).filter((i) => i.description);
      if (!items.length) problems.push(t('No items.', 'لا توجد بنود.'));
      if (items.some((i) => i.unit_price === null)) problems.push(t('A price is missing.', 'سعر أحد البنود غير محدد.'));

      // Resolve the customer by name inside THIS business only.
      const name = typeof raw.customer_name === 'string' ? raw.customer_name.trim().slice(0, 120) : '';
      let customerId: string | null = null;
      let customerName: string | null = name || null;
      if (name) {
        const pattern = name.replace(/[\\%_]/g, (c) => `\\${c}`); // exact, case-insensitive
        const byName = await db.from('customers').select('id, name').eq('business_id', businessId).ilike('name', pattern).limit(2);
        let matches = byName.data ?? [];
        if (!matches.length) {
          const byAr = await db.from('customers').select('id, name').eq('business_id', businessId).ilike('name_ar', pattern).limit(2);
          matches = byAr.data ?? [];
        }
        if (matches.length === 1) { customerId = matches[0].id; customerName = matches[0].name; }
        else if (matches.length > 1) problems.push(t(`More than one customer is called "${name}".`, `يوجد أكثر من عميل باسم "${name}".`));
      }
      const dueDate = date(raw.due_date);
      if (dueDate && dueDate < businessToday()) problems.push(t('The due date is in the past.', 'تاريخ الاستحقاق في الماضي.'));
      const args = {
        customer_id: customerId,
        customer_name: customerName,
        new_customer: !!name && !customerId,
        items,
        due_date: dueDate,
        notes: typeof raw.notes === 'string' ? raw.notes.slice(0, 500) : null,
        discount: Number.isFinite(num(raw.discount)) && num(raw.discount) > 0 ? num(raw.discount) : 0,
        currency,
      };
      const lines = items.map((i) => `${i.quantity} × ${i.description}${i.unit_price !== null ? ` @ ${i.unit_price}` : ''}`).join(', ');
      return { arguments: args, summary: t(`Invoice${customerName ? ` for ${customerName}` : ''}: ${lines}`, `فاتورة${customerName ? ` لـ ${customerName}` : ''}: ${lines}`), problems };
    }

    if (tool === 'record_expense') {
      const amount = num(raw.amount);
      if (!(amount > 0)) problems.push(t('The amount is missing.', 'المبلغ غير محدد.'));
      const spentAt = date(raw.spent_at) ?? businessToday();
      if (spentAt > businessToday()) problems.push(t('The date is in the future.', 'التاريخ في المستقبل.'));
      const category = (typeof raw.category === 'string' && raw.category.trim()) ? raw.category.trim().slice(0, 60) : 'Other';
      const args = {
        amount: amount > 0 ? amount : null,
        category,
        description: typeof raw.description === 'string' ? raw.description.trim().slice(0, 300) : null,
        spent_at: spentAt,
        currency,
      };
      return { arguments: args, summary: t(`Expense: ${category} — ${amount > 0 ? amount : '?'} ${currency} on ${spentAt}`, `مصروف: ${category} — ${amount > 0 ? amount : '?'} ${currency} بتاريخ ${spentAt}`), problems };
    }

    // record_payment
    const amount = num(raw.amount);
    if (!(amount > 0)) problems.push(t('The amount is missing.', 'المبلغ غير محدد.'));
    const invoiceNumber = typeof raw.invoice_number === 'string' ? raw.invoice_number.trim().toUpperCase() : '';
    const { data: inv } = invoiceNumber
      ? await db.from('invoices').select('id, invoice_number, total, amount_paid, status, currency')
          .eq('business_id', businessId).eq('invoice_number', invoiceNumber).maybeSingle()
      : { data: null as any };
    if (!inv) problems.push(t(`Invoice ${invoiceNumber || '?'} was not found.`, `لم يتم العثور على الفاتورة ${invoiceNumber || '?'}.`));
    else {
      const outstanding = Number(inv.total) - Number(inv.amount_paid);
      if (['void', 'draft', 'paid'].includes(inv.status)) problems.push(t(`Invoice ${inv.invoice_number} cannot take a payment (${inv.status}).`, `لا يمكن تسجيل دفعة على الفاتورة ${inv.invoice_number} (${inv.status}).`));
      else if (amount > outstanding + 0.005) problems.push(t(`That is more than the ${outstanding.toFixed(2)} ${inv.currency} still owed.`, `المبلغ أكبر من المتبقي ${outstanding.toFixed(2)} ${inv.currency}.`));
    }
    const method = (PAYMENT_METHODS as readonly string[]).includes(String(raw.method))
      ? (raw.method as PaymentMethod)
      : raw.method === 'wallet' ? 'mobile_wallet' : 'cash';
    const paidAt = date(raw.paid_at) ?? businessToday();
    if (paidAt > businessToday()) problems.push(t('The payment date is in the future.', 'تاريخ الدفع في المستقبل.'));
    const args = { invoice_id: inv?.id ?? null, invoice_number: inv?.invoice_number ?? invoiceNumber, amount: amount > 0 ? amount : null, method, paid_at: paidAt };
    return { arguments: args, summary: t(`Payment of ${amount > 0 ? amount : '?'} ${inv?.currency ?? currency} on ${args.invoice_number} (${method})`, `دفعة ${amount > 0 ? amount : '?'} ${inv?.currency ?? currency} على ${args.invoice_number} (${method})`), problems };
  }

  /** ── create_customer ── */
  private async prepareCreateCustomer(
    db: ReturnType<SupabaseService['forUser']>,
    businessId: string,
    raw: Record<string, unknown>,
    ar: boolean,
  ): Promise<{ arguments: Record<string, unknown>; summary: string; problems: string[] }> {
    const t = (en: string, arText: string) => (ar ? arText : en);
    const problems: string[] = [];

    const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 160) : '';
    if (!name) problems.push(t('Customer name is required.', 'اسم العميل مطلوب.'));
    else {
      const pattern = name.replace(/[\\%_]/g, (c) => `\\${c}`);
      const { data: existing } = await db.from('customers').select('id').eq('business_id', businessId).ilike('name', pattern).limit(1);
      if (existing?.length) problems.push(t(`A customer named "${name}" already exists.`, `يوجد عميل بالفعل باسم "${name}".`));
    }

    const nameAr = typeof raw.name_ar === 'string' ? raw.name_ar.trim().slice(0, 160) : null;
    const phone   = typeof raw.phone   === 'string' ? raw.phone.trim().slice(0, 40)    : null;
    const email   = typeof raw.email   === 'string' ? raw.email.trim().slice(0, 254)   : null;
    const company = typeof raw.company === 'string' ? raw.company.trim().slice(0, 160) : null;
    const notes   = typeof raw.notes   === 'string' ? raw.notes.trim().slice(0, 1000)  : null;

    const args = { name: name || null, name_ar: nameAr || null, phone: phone || null, email: email || null, company: company || null, notes: notes || null };
    return {
      arguments: args,
      summary: t(`New customer: ${name}${phone ? ` (${phone})` : ''}`, `عميل جديد: ${name}${phone ? ` (${phone})` : ''}`),
      problems,
    };
  }

  /** ── void_invoice ── */
  private async prepareVoidInvoice(
    db: ReturnType<SupabaseService['forUser']>,
    businessId: string,
    raw: Record<string, unknown>,
    ar: boolean,
  ): Promise<{ arguments: Record<string, unknown>; summary: string; problems: string[] }> {
    const t = (en: string, arText: string) => (ar ? arText : en);
    const problems: string[] = [];

    const invoiceNumber = typeof raw.invoice_number === 'string' ? raw.invoice_number.trim().toUpperCase() : '';
    if (!invoiceNumber) {
      problems.push(t('Invoice number is required.', 'رقم الفاتورة مطلوب.'));
      return { arguments: {}, summary: t('Void invoice', 'إلغاء فاتورة'), problems };
    }

    const { data: inv } = await db.from('invoices')
      .select('id, invoice_number, total, amount_paid, status, currency')
      .eq('business_id', businessId).eq('invoice_number', invoiceNumber).maybeSingle();

    if (!inv) {
      problems.push(t(`Invoice ${invoiceNumber} was not found.`, `لم يتم العثور على الفاتورة ${invoiceNumber}.`));
      return { arguments: { invoice_number: invoiceNumber }, summary: t(`Void ${invoiceNumber}`, `إلغاء ${invoiceNumber}`), problems };
    }
    if (inv.status === 'void') problems.push(t(`Invoice ${inv.invoice_number} is already void.`, `الفاتورة ${inv.invoice_number} ملغاة بالفعل.`));
    if (Number(inv.amount_paid) > 0) problems.push(t(`Invoice ${inv.invoice_number} has recorded payments. Remove the payments first, then void it.`, `الفاتورة ${inv.invoice_number} عليها مدفوعات. احذف المدفوعات أولاً ثم ألغِها.`));

    const reason = typeof raw.reason === 'string' ? raw.reason.trim().slice(0, 200) : null;
    const args = { invoice_id: inv.id, invoice_number: inv.invoice_number, reason };
    return {
      arguments: args,
      summary: t(`Void invoice ${inv.invoice_number} (${inv.total} ${inv.currency})`, `إلغاء الفاتورة ${inv.invoice_number} (${inv.total} ${inv.currency})`),
      problems,
    };
  }

  /** ── edit_invoice ── */
  private async prepareEditInvoice(
    db: ReturnType<SupabaseService['forUser']>,
    businessId: string,
    raw: Record<string, unknown>,
    ar: boolean,
  ): Promise<{ arguments: Record<string, unknown>; summary: string; problems: string[] }> {
    const t = (en: string, arText: string) => (ar ? arText : en);
    const problems: string[] = [];
    const date = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);

    const invoiceNumber = typeof raw.invoice_number === 'string' ? raw.invoice_number.trim().toUpperCase() : '';
    if (!invoiceNumber) {
      problems.push(t('Invoice number is required.', 'رقم الفاتورة مطلوب.'));
      return { arguments: {}, summary: t('Edit invoice', 'تعديل فاتورة'), problems };
    }

    const { data: inv } = await db.from('invoices')
      .select('id, invoice_number, total, amount_paid, status, currency, due_date, notes, discount_amount')
      .eq('business_id', businessId).eq('invoice_number', invoiceNumber).maybeSingle();

    if (!inv) {
      problems.push(t(`Invoice ${invoiceNumber} was not found.`, `لم يتم العثور على الفاتورة ${invoiceNumber}.`));
      return { arguments: { invoice_number: invoiceNumber }, summary: t(`Edit ${invoiceNumber}`, `تعديل ${invoiceNumber}`), problems };
    }
    if (inv.status === 'void') {
      problems.push(t(`Invoice ${inv.invoice_number} is void and cannot be edited.`, `الفاتورة ${inv.invoice_number} ملغاة ولا يمكن تعديلها.`));
    }
    if (inv.status === 'paid') {
      problems.push(t(`Invoice ${inv.invoice_number} is fully paid and cannot be edited.`, `الفاتورة ${inv.invoice_number} مدفوعة بالكامل ولا يمكن تعديلها.`));
    }

    const dueDate = date(raw.due_date);
    const notes   = typeof raw.notes === 'string' ? raw.notes.trim().slice(0, 2000) : undefined;
    const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
    const discount = Number.isFinite(num(raw.discount)) && num(raw.discount) >= 0 ? num(raw.discount) : undefined;

    if (!dueDate && notes === undefined && discount === undefined) {
      problems.push(t('Nothing to edit — specify a due date, notes, or discount.', 'لا يوجد شيء للتعديل — حدد تاريخ الاستحقاق أو الملاحظات أو الخصم.'));
    }

    const changes: string[] = [];
    if (dueDate) changes.push(t(`due date → ${dueDate}`, `تاريخ الاستحقاق → ${dueDate}`));
    if (notes !== undefined) changes.push(t('notes updated', 'تم تحديث الملاحظات'));
    if (discount !== undefined) changes.push(t(`discount → ${discount}`, `خصم → ${discount}`));

    const args = {
      invoice_id: inv.id,
      invoice_number: inv.invoice_number,
      due_date: dueDate ?? null,
      notes: notes ?? null,
      discount: discount ?? null,
    };
    return {
      arguments: args,
      summary: t(
        `Edit ${inv.invoice_number}: ${changes.join(', ') || 'no changes specified'}`,
        `تعديل ${inv.invoice_number}: ${changes.join(', ') || 'لا تغييرات محددة'}`,
      ),
      problems,
    };
  }

  /** ── send_payment_reminder ── */
  private async prepareSendPaymentReminder(
    db: ReturnType<SupabaseService['forUser']>,
    businessId: string,
    raw: Record<string, unknown>,
    ar: boolean,
  ): Promise<{ arguments: Record<string, unknown>; summary: string; problems: string[] }> {
    const t = (en: string, arText: string) => (ar ? arText : en);
    const problems: string[] = [];

    const invoiceNumber = typeof raw.invoice_number === 'string' ? raw.invoice_number.trim().toUpperCase() : '';
    if (!invoiceNumber) {
      problems.push(t('Invoice number is required.', 'رقم الفاتورة مطلوب.'));
      return { arguments: {}, summary: t('Send payment reminder', 'إرسال تذكير بالدفع'), problems };
    }

    const { data: inv } = await db.from('invoices')
      .select('id, invoice_number, total, amount_paid, status, currency, customer:customers(name)')
      .eq('business_id', businessId).eq('invoice_number', invoiceNumber).maybeSingle();

    if (!inv) {
      problems.push(t(`Invoice ${invoiceNumber} was not found.`, `لم يتم العثور على الفاتورة ${invoiceNumber}.`));
      return { arguments: { invoice_number: invoiceNumber }, summary: t(`Reminder for ${invoiceNumber}`, `تذكير بالفاتورة ${invoiceNumber}`), problems };
    }
    if (inv.status === 'void') problems.push(t(`Invoice ${inv.invoice_number} is void — no reminder needed.`, `الفاتورة ${inv.invoice_number} ملغاة — لا داعي لتذكير.`));
    if (inv.status === 'paid') problems.push(t(`Invoice ${inv.invoice_number} is fully paid — no reminder needed.`, `الفاتورة ${inv.invoice_number} مدفوعة بالكامل — لا داعي لتذكير.`));

    const outstanding = Number(inv.total) - Number(inv.amount_paid);
    const lang = typeof raw.language === 'string' && ['ar', 'en'].includes(raw.language) ? (raw.language as 'ar' | 'en') : (ar ? 'ar' : 'en');
    const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, 200) : null;
    const customerName = (inv.customer as any)?.name ?? null;

    const args = { invoice_id: inv.id, invoice_number: inv.invoice_number, language: lang, note };
    return {
      arguments: args,
      summary: t(
        `Reminder for ${inv.invoice_number} (${outstanding.toFixed(2)} ${inv.currency}${customerName ? ` — ${customerName}` : ''})`,
        `تذكير بالفاتورة ${inv.invoice_number} (${outstanding.toFixed(2)} ${inv.currency}${customerName ? ` — ${customerName}` : ''})`,
      ),
      problems,
    };
  }

  // ── Smart CFO Alerts ──────────────────────────────────────────────────────

  /**
   * Proactively surface alerts the owner should act on now.
   * No AI model call — 100% Postgres data so it's free, fast, and always accurate.
   */
  async alerts(token: string, businessId: string) {
    const db = this.supabase.forUser(token);
    const today = businessToday();
    const in14Days = addDays(today, 14);

    const [
      { data: overdue },
      { data: dueSoon },
      { data: summary },
      { data: biz },
    ] = await Promise.all([
      // Overdue invoices
      db.from('invoices')
        .select('id, invoice_number, total, amount_paid, due_date, customer:customers(name, phone)')
        .eq('business_id', businessId).eq('status', 'overdue')
        .order('due_date', { ascending: true }).limit(10),

      // Invoices due within 14 days (not yet overdue)
      db.from('invoices')
        .select('id, invoice_number, total, amount_paid, due_date, customer:customers(name, phone)')
        .eq('business_id', businessId).in('status', ['sent', 'partial'])
        .gte('due_date', today).lte('due_date', in14Days)
        .order('due_date', { ascending: true }).limit(10),

      // Business summary for cash flow alert
      db.rpc('business_summary', { p_business_id: businessId, p_from: addDays(today, -30), p_to: today }),

      db.from('businesses').select('default_currency').eq('id', businessId).maybeSingle(),
    ]);

    const cur = ((biz as any)?.default_currency as string) ?? 'EGP';
    const alerts: Array<{
      type: string;
      severity: 'high' | 'medium' | 'low';
      title: string;
      titleAr: string;
      body: string;
      bodyAr: string;
      data?: Record<string, unknown>;
    }> = [];

    // Overdue invoices
    const overdueInvoices = overdue ?? [];
    if (overdueInvoices.length) {
      const totalOverdue = overdueInvoices.reduce(
        (s: number, i: any) => s + (Number(i.total) - Number(i.amount_paid)), 0,
      );
      alerts.push({
        type: 'overdue_invoices',
        severity: 'high',
        title: `${overdueInvoices.length} Overdue Invoice${overdueInvoices.length > 1 ? 's' : ''}`,
        titleAr: `${overdueInvoices.length} فاتورة متأخرة`,
        body: `You have ${overdueInvoices.length} overdue invoice(s) with ${AiService.money(totalOverdue, cur)} still unpaid. A friendly reminder usually helps.`,
        bodyAr: `لديك ${overdueInvoices.length} فاتورة متأخرة، والمتبقي ${AiService.money(totalOverdue, cur)}. تذكير ودّي غالبًا ما يساعد.`,
        data: {
          count: overdueInvoices.length,
          total: Number(totalOverdue.toFixed(2)),
          currency: cur,
          invoices: overdueInvoices.map((i: any) => ({
            id: i.id,
            number: i.invoice_number,
            outstanding: Number((Number(i.total) - Number(i.amount_paid)).toFixed(2)),
            dueDate: i.due_date,
            customer: (i.customer as any)?.name ?? null,
            phone: (i.customer as any)?.phone ?? null,
          })),
        },
      });
    }

    // Due soon
    const dueSoonInvoices = dueSoon ?? [];
    if (dueSoonInvoices.length) {
      alerts.push({
        type: 'due_soon',
        severity: 'medium',
        title: `${dueSoonInvoices.length} Invoice${dueSoonInvoices.length > 1 ? 's' : ''} Due in 14 Days`,
        titleAr: `${dueSoonInvoices.length} فاتورة تستحق خلال 14 يوم`,
        body: `${dueSoonInvoices.length} invoice(s) are due within two weeks. Follow up to avoid overdues.`,
        bodyAr: `${dueSoonInvoices.length} فاتورة تستحق خلال أسبوعين. تابع لتجنب التأخير.`,
        data: { invoices: dueSoonInvoices.map((i: any) => ({ id: i.id, number: i.invoice_number, dueDate: i.due_date, customer: (i.customer as any)?.name })) },
      });
    }

    // Low cash flow (expenses > collected in last 30 days)
    const fin = summary as any;
    if (fin && Number(fin.expenses) > Number(fin.collected) * 1.1) {
      alerts.push({
        type: 'cash_flow_warning',
        severity: 'high',
        title: 'Cash Flow Warning',
        titleAr: 'تحذير التدفق النقدي',
        body: `In the last 30 days you spent ${AiService.money(Number(fin.expenses), cur)} and received ${AiService.money(Number(fin.collected), cur)}.`,
        bodyAr: `خلال آخر 30 يومًا صرفت ${AiService.money(Number(fin.expenses), cur)} واستلمت ${AiService.money(Number(fin.collected), cur)}.`,
        data: { collected: fin.collected, expenses: fin.expenses, netProfit: fin.net_profit },
      });
    }

    // Low collection rate. collection_rate is null when there's no collectible
    // basis — never fire the alert (or show "0%") in that case.
    if (fin && fin.collection_rate != null && Number(fin.collection_rate) < 50 && Number(fin.revenue ?? fin.invoiced) > 0) {
      alerts.push({
        type: 'low_collection_rate',
        severity: 'medium',
        title: `Low Collection Rate: ${fin.collection_rate}%`,
        titleAr: `معدل تحصيل منخفض: ${fin.collection_rate}%`,
        body: `Only ${fin.collection_rate}% of what you invoiced in the last 30 days has been paid so far.`,
        bodyAr: `تم تحصيل ${fin.collection_rate}% فقط مما أصدرته من فواتير خلال آخر 30 يومًا حتى الآن.`,
      });
    }

    return {
      generatedAt: new Date().toISOString(),
      period: '30 days',
      alertCount: alerts.length,
      alerts,
    };
  }

  // ── Executive financial audit (Groq narrative over deterministic facts) ────

  /**
   * The "Raqimo AI Executive Financial Audit" card. Groq writes a short,
   * plain-language, bilingual business-health narrative — but ONLY phrases the
   * numbers computed by Postgres (same non-negotiable rule as /ai/ask). Always
   * returns content: if Groq is disabled or fails, a deterministic fallback is
   * built from the insights engine, so the card never gets stuck on "Try again".
   */
  async executiveAudit(token: string, businessId: string) {
    const period = ReportsService.resolveHomePeriod('month');
    const [home, insightsRes, aging, debtors] = await Promise.all([
      this.reports.home(token, businessId, period).catch(() => null) as Promise<any>,
      this.insights.insights(token, businessId, 5).catch(() => ({ insights: [] as any[] })),
      (this.reports.receivablesAging?.(token, businessId) ?? Promise.resolve([])).catch(() => []) as Promise<any>,
      (this.reports.topDebtors?.(token, businessId, 5) ?? Promise.resolve([])).catch(() => []) as Promise<any>,
    ]);
    const insights = insightsRes.insights ?? [];
    const currency = home?.currency_code ?? 'EGP';
    const generatedAt = new Date().toISOString();

    // First-time / zero-data business: greet them warmly instead of showing
    // "you kept EGP 0" — and skip the wasted model call. This is the default
    // state EVERY new user sees before they add their first invoice/expense.
    if (AiService.isEmptyHome(home)) {
      return { source: 'welcome' as const, generatedAt, ...AiService.buildWelcome(), insights };
    }

    // The verdict is decided here from the numbers (F-13); the model may only phrase it.
    const health = assessHealth({
      currency,
      net_cash: Number(home?.net_cash ?? home?.net_profit ?? 0),
      collected: Number(home?.collected ?? 0),
      collection_rate: home?.collection_rate ?? null,
      outstanding: Number(home?.outstanding ?? 0),
      aging: Array.isArray(aging) ? aging : [],
      debtors: Array.isArray(debtors) ? debtors : [],
    });
    const verdictOut = { verdict: health.verdict, reasons: health.reasons.map(({ code, severity, en, ar }) => ({ code, severity, en, ar })) };
    const fallback = AiService.buildAuditFallback(home, insights, currency, health);
    if (!this.enabled) {
      return { source: 'fallback' as const, generatedAt, ...fallback, ...verdictOut, insights };
    }

    try {
      const facts = {
        period: home.period,
        currency,
        // Canonical KPI names (contract E). Values come straight from the single
        // Home source, so the audit can never disagree with the Home cards.
        invoiced: home.invoiced, collected: home.collected, expenses: home.expenses,
        net_cash: home.net_cash, collection_rate: home.collection_rate,
        outstanding: home.outstanding, outstanding_invoice_count: home.outstanding_invoice_count,
        changes: {
          invoiced: home.invoiced_change_pct, collected: home.collected_change_pct,
          expenses: home.expenses_change_pct, net_cash: home.net_cash_change_pct,
        },
        overdue: health.overdue,
        verdict: health.verdict,
        verdict_reasons: health.reasons.map((r) => r.en),
        detected_insights: insights.map((i: any) => ({ id: i.id, en: i.body.en })),
      };

      const system = [
        'You are the CFO of a small business, writing a short executive audit for the owner in Raqimo.',
        'The owner knows nothing about accounting. No jargon. Warm, sharp, direct.',
        'RULES (non-negotiable):',
        '1. Every figure you mention must come VERBATIM from the FACTS block. Never compute, estimate, or invent a number.',
        '2. A change value of null means "no comparison available" — do not describe a change for it.',
        '3. Return ONLY a JSON object with these keys, each a plain string:',
        '   { "headline_en", "headline_ar", "summary_en", "summary_ar",',
        '     "actions_en": [up to 3 short imperative next steps], "actions_ar": [same in Arabic] }',
        '4. headline: one punchy line on overall health. summary: 2–3 sentences. Mirror EN and AR meaning.',
        '5. FACTS.verdict is FINAL (healthy | needs_attention | at_risk). The headline must match it. Unless it is "healthy",',
        '   never call anything healthy, strong, great, solid or on track — lead with the first of FACTS.verdict_reasons.',
        '6. Never mention VAT, tax, tax registration or filing returns — there are no tax facts here and Raqimo cannot file them.',
        '7. Actions must be things the owner can do in Raqimo: send a payment reminder, call a customer, review or record expenses, create an invoice, set a budget.',
        `Currency is ${currency}. Format money plainly, e.g. "${currency} 38,618".`,
      ].join('\n');

      const raw = await this.groqChat(
        [{ role: 'system', content: system }, { role: 'user', content: 'FACTS:\n' + JSON.stringify(facts) }],
        { json: true, maxTokens: 700, meter: { businessId, kind: 'ai_audit' } },
      );
      const p = JSON.parse(raw.content ?? '{}');
      const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
      const arr = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).slice(0, 3) : []);

      const headlineEn = str(p.headline_en), headlineAr = str(p.headline_ar);
      const summaryEn = str(p.summary_en), summaryAr = str(p.summary_ar);
      // If the model gave us an unusable payload, fall back rather than show a broken card.
      if (!headlineEn || !headlineAr || !summaryEn || !summaryAr) {
        return { source: 'fallback' as const, generatedAt, ...fallback, ...verdictOut, insights };
      }
      // A model that contradicts the numbers ("healthy" with money 111 days late) or talks tax is not shown.
      if ([headlineEn, headlineAr, summaryEn, summaryAr].some((t) => contradicts(t, health.verdict))) {
        this.logger.warn(`executiveAudit: model text contradicted verdict ${health.verdict}; using deterministic copy`);
        return { source: 'fallback' as const, generatedAt, ...fallback, ...verdictOut, insights };
      }
      const actionsAr = arr(p.actions_ar);
      const actions = arr(p.actions_en)
        .map((en: string, idx: number) => ({ en, ar: actionsAr[idx] ?? en }))
        .filter((a) => allowedAction(a.en) && allowedAction(a.ar));
      return {
        source: 'ai' as const,
        generatedAt,
        headline: { en: headlineEn, ar: headlineAr },
        summary: { en: summaryEn, ar: summaryAr },
        actions: actions.length ? actions : fallback.actions,
        ...verdictOut,
        insights,
      };
    } catch (e) {
      this.logger.warn(`executiveAudit fell back to deterministic: ${(e as Error).message}`);
      return { source: 'fallback' as const, generatedAt, ...fallback, ...verdictOut, insights };
    }
  }

  /**
   * True when the business has no financial footprint yet — no invoices, nothing
   * collected, no expenses, nothing outstanding (or the payload is missing). This
   * is the brand-new user on day one.
   */
  private static isEmptyHome(home: any): boolean {
    if (!home) return true;
    const zero = (v: unknown) => !Number(v ?? 0);
    return zero(home.revenue) && zero(home.collected) && zero(home.expenses) && zero(home.outstanding);
  }

  /**
   * Warm first-run audit for a business with no data yet — bilingual, no model
   * call. Guides the owner to their first action instead of showing empty zeros.
   */
  private static buildWelcome() {
    return {
      headline: {
        en: 'Welcome to Raqimo 👋',
        ar: 'أهلاً بيك في رقيمو 👋',
      },
      summary: {
        en: "Add your first invoice or expense and I'll start tracking your money — what you billed, what you collected, and who still owes you.",
        ar: 'ابدأ بأول فاتورة أو مصروف وأنا هبدأ أتابع فلوسك — اللي فوترته، اللي حصّلته، ومين لسه عليه فلوس.',
      },
      actions: [
        { en: 'Create your first invoice', ar: 'اعمل أول فاتورة' },
        { en: 'Record an expense', ar: 'سجّل أول مصروف' },
        { en: 'Add a customer', ar: 'ضيف عميل' },
      ],
    };
  }

  /** Deterministic audit built purely from computed figures + insights. */
  private static buildAuditFallback(home: any, insights: any[], currency: string, health?: { verdict: Verdict; reasons: Reason[] }) {
    const money = (n: number) => `${currency} ${Math.round(Number(n ?? 0)).toLocaleString('en-US')}`;
    // net_cash is canonical; net_profit kept as a back-compat alias on the payload.
    const net = Number(home?.net_cash ?? home?.net_profit ?? 0);
    // collection_rate is null when there is no collectible basis — don't say "0%".
    const rate: number | null = home?.collection_rate ?? null;
    const healthy = net >= 0;
    // The most serious computed reason leads; otherwise the month's net cash.
    const top = health?.reasons[0];
    const headline = top ? { en: top.en, ar: top.ar } : {
      en: healthy ? `You kept ${money(net)} this month` : `You spent ${money(-net)} more than you kept`,
      ar: healthy ? `احتفظت بـ ${money(net)} الشهر ده` : `صرفت ${money(-net)} أكتر مما احتفظت`,
    };
    const owedEn = home ? `you're owed ${money(home.outstanding)} across ${home.outstanding_invoice_count} invoice(s)` : '';
    const owedAr = home ? `مستحقلك ${money(home.outstanding)} على ${home.outstanding_invoice_count} فاتورة` : '';
    const summary = rate == null
      ? {
          en: owedEn ? `${owedEn.charAt(0).toUpperCase()}${owedEn.slice(1)}.` : 'No billing activity to summarise yet.',
          ar: owedAr ? `${owedAr}.` : 'لا يوجد نشاط فوترة لعرضه بعد.',
        }
      : {
          en: `You've collected ${rate}% of what you billed${owedEn ? `, and ${owedEn}` : ''}.`,
          ar: `حصّلت ${rate}% من اللي فوترته${owedAr ? `، و${owedAr}` : ''}.`,
        };
    const actions = insights
      .map((i: any) => ({ en: i.title.en, ar: i.title.ar }))
      .filter((a: { en: string; ar: string }) => !health || (!contradicts(a.en, health.verdict) && !contradicts(a.ar, health.verdict)))
      .slice(0, 3);
    return { headline, summary, actions };
  }

  /** Whole-currency money, e.g. "EGP 7,120". */
  private static money(n: number, currency: string): string {
    return `${currency} ${Math.round(Number(n ?? 0)).toLocaleString('en-US')}`;
  }

  // ── Screen-scoped intelligence (Raqimo Intelligence in every feature) ──────

  /**
   * ONE reusable AI analysis surface for every screen. Postgres computes the
   * numbers; Groq phrases a short, plain-language, bilingual CFO note grounded
   * ONLY in those numbers (same non-negotiable rule as /ai/ask + /ai/audit).
   * Always returns content: a deterministic fallback when the model is off/fails,
   * and a warm welcome for a screen with no data yet — so no card ever gets stuck.
   *
   * scope: overview (→ executive audit) | customers | expenses | cashflow | invoices
   */
  async screenAnalysis(token: string, businessId: string, scopeRaw?: string) {
    const allowed = ['overview', 'customers', 'expenses', 'cashflow', 'invoices'];
    const scope = allowed.includes((scopeRaw ?? '').toLowerCase())
      ? (scopeRaw as string).toLowerCase()
      : 'overview';

    if (scope === 'overview') {
      return { scope, ...(await this.executiveAudit(token, businessId)) };
    }

    const r = ReportsService.resolveHomePeriod('month');
    const period = { from: r.from, to: r.to };
    const generatedAt = new Date().toISOString();

    const { currency, facts, empty, health } = await this.gatherScope(token, businessId, scope, r, period);
    const verdictOut = health ? { verdict: health.verdict, reasons: health.reasons.map(({ code, severity, en, ar }) => ({ code, severity, en, ar })) } : {};

    if (empty) {
      return { source: 'welcome' as const, scope, generatedAt, ...AiService.buildScopeWelcome(scope) };
    }

    const fallback = { ...AiService.buildScopeFallback(scope, facts, currency, health), ...verdictOut };
    if (!this.enabled) {
      return { source: 'fallback' as const, scope, generatedAt, ...fallback };
    }

    try {
      const raw = await this.groqChat(
        [
          { role: 'system', content: AiService.scopeSystem(scope, currency) },
          { role: 'user', content: 'FACTS:\n' + JSON.stringify(facts) },
        ],
        { json: true, maxTokens: 600, meter: { businessId, kind: 'ai_screen' } },
      );
      const p = JSON.parse(raw.content ?? '{}');
      const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
      const arr = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).slice(0, 3) : []);
      const hEn = str(p.headline_en), hAr = str(p.headline_ar), sEn = str(p.summary_en), sAr = str(p.summary_ar);
      if (!hEn || !hAr || !sEn || !sAr) {
        return { source: 'fallback' as const, scope, generatedAt, ...fallback };
      }
      // The model may only phrase the verdict: an upbeat note on a business at risk falls back.
      if (health && [hEn, hAr, sEn, sAr].some((t) => contradicts(t, health.verdict))) {
        this.logger.warn(`screenAnalysis(${scope}) contradicted verdict ${health.verdict}; using deterministic note`);
        return { source: 'fallback' as const, scope, generatedAt, ...fallback };
      }
      return {
        source: 'ai' as const,
        scope,
        generatedAt,
        headline: { en: hEn, ar: hAr },
        summary: { en: sEn, ar: sAr },
        actions: arr(p.actions_en).map((en: string, i: number) => ({ en, ar: arr(p.actions_ar)[i] ?? en }))
          .filter((a: { en: string; ar: string }) => allowedAction(a.en) && allowedAction(a.ar)),
        ...verdictOut,
      };
    } catch (e) {
      this.logger.warn(`screenAnalysis(${scope}) fell back to deterministic: ${(e as Error).message}`);
      return { source: 'fallback' as const, scope, generatedAt, ...fallback };
    }
  }

  /** Gather the deterministic facts a scope needs, reusing existing report RPCs. */
  private async gatherScope(
    token: string, businessId: string, scope: string,
    r: ReturnType<typeof ReportsService.resolveHomePeriod>, period: { from: string; to: string },
  ): Promise<{ currency: string; facts: any; empty: boolean; health?: ReturnType<typeof assessHealth> }> {
    switch (scope) {
      case 'customers': {
        const [top, debtors] = await Promise.all([
          this.reports.topCustomers(token, businessId, period, 5).catch(() => []) as Promise<any[]>,
          this.reports.topDebtors(token, businessId, 5).catch(() => []) as Promise<any[]>,
        ]);
        const empty = !(Array.isArray(top) && top.length) && !(Array.isArray(debtors) && debtors.length);
        return {
          currency: 'EGP',
          facts: { period, top_customers: top ?? [], top_debtors: debtors ?? [] },
          empty,
        };
      }
      case 'expenses': {
        const [cur, prev, burn] = await Promise.all([
          this.reports.expensesByCategory(token, businessId, period).catch(() => []) as Promise<any[]>,
          this.reports.expensesByCategory(token, businessId, { from: r.prevFrom, to: r.prevTo }).catch(() => []) as Promise<any[]>,
          this.reports.burnRate(token, businessId).catch(() => null) as Promise<any>,
        ]);
        const total = (cur ?? []).reduce((s: number, c: any) => s + Number(c.amount ?? 0), 0);
        return {
          currency: 'EGP',
          facts: { period, by_category: cur ?? [], prev_by_category: prev ?? [], burn },
          empty: total <= 0,
        };
      }
      case 'cashflow': {
        const [forecast, burn, home, aging, debtors] = await Promise.all([
          this.reports.cashFlowForecast(token, businessId, 90).catch(() => null) as Promise<any>,
          this.reports.burnRate(token, businessId).catch(() => null) as Promise<any>,
          this.reports.home(token, businessId, r).catch(() => null) as Promise<any>,
          (this.reports.receivablesAging?.(token, businessId) ?? Promise.resolve([])).catch(() => []) as Promise<any>,
          (this.reports.topDebtors?.(token, businessId, 5) ?? Promise.resolve([])).catch(() => []) as Promise<any>,
        ]);
        const empty = AiService.isEmptyHome(home) && !(forecast && Number(forecast.expected_total) > 0);
        const currency = home?.currency_code ?? 'EGP';
        // "Healthy" is decided from the same rules as the Home audit (net cash, overdue age, collection
        // rate) — never from burn rate alone, which ignores money stuck in old unpaid invoices.
        const health = assessHealth({
          currency,
          net_cash: Number(home?.net_cash ?? home?.net_profit ?? 0),
          collected: Number(home?.collected ?? 0),
          collection_rate: home?.collection_rate ?? null,
          outstanding: Number(home?.outstanding ?? 0),
          aging: Array.isArray(aging) ? aging : [],
          debtors: Array.isArray(debtors) ? debtors : [],
        });
        return {
          currency,
          facts: {
            forecast, burn,
            outstanding: home?.outstanding ?? 0,
            outstanding_invoice_count: home?.outstanding_invoice_count ?? 0,
            ...health.overdue,
            verdict: health.verdict,
            verdict_reasons: health.reasons.map((x) => x.en),
          },
          empty,
          health,
        };
      }
      case 'invoices':
      default: {
        const [aging, home] = await Promise.all([
          this.reports.receivablesAging(token, businessId).catch(() => []) as Promise<any[]>,
          this.reports.home(token, businessId, r).catch(() => null) as Promise<any>,
        ]);
        return {
          currency: home?.currency_code ?? 'EGP',
          facts: {
            revenue: home?.revenue ?? 0,
            collected: home?.collected ?? 0,
            outstanding: home?.outstanding ?? 0,
            outstanding_invoice_count: home?.outstanding_invoice_count ?? 0,
            collection_rate: home?.collection_rate ?? null,
            aging: aging ?? [],
          },
          empty: AiService.isEmptyHome(home),
        };
      }
    }
  }

  /** Per-scope Groq system prompt. Numbers stay verbatim from FACTS. */
  private static scopeSystem(scope: string, currency: string): string {
    const focus: Record<string, string> = {
      customers: 'Focus on who owes the most, who is oldest-overdue to chase first, and the best customers to nurture.',
      expenses: 'Focus on where the money went, the biggest category, and any spending that jumped vs last period.',
      cashflow: 'Focus on money expected in the next 90 days, whether they are burning cash, and runway. FACTS.verdict is already decided from the numbers: never call the position healthy, fine or strong unless verdict is "healthy"; when it is not, lead with the first of verdict_reasons.',
      invoices: 'Focus on how much is billed vs collected, what is still outstanding, and the overdue aging.',
    };
    return [
      'You are the CFO of a small business, writing a short plain-language note for the owner on ONE screen of Raqimo.',
      'The owner knows nothing about accounting. No jargon. Warm, sharp, direct.',
      focus[scope] ?? '',
      'RULES (non-negotiable):',
      '1. Every figure you mention must come VERBATIM from the FACTS block. Never compute, estimate, or invent a number.',
      '2. A null/absent value means "no data" — do not describe it.',
      '3. Return ONLY a JSON object with these keys, each a plain string:',
      '   { "headline_en","headline_ar","summary_en","summary_ar","actions_en":[up to 3 short imperative steps],"actions_ar":[same in Arabic] }',
      '4. headline: one punchy line. summary: 2–3 sentences. Mirror EN and AR meaning.',
      `Currency is ${currency}. Format money plainly, e.g. "${currency} 7,120".`,
    ].join('\n');
  }

  /** Warm first-run copy per screen, bilingual. No model call. */
  private static buildScopeWelcome(scope: string) {
    const w: Record<string, { headline: any; summary: any; actions: any[] }> = {
      customers: {
        headline: { en: 'No customers yet', ar: 'لسه مفيش عملاء' },
        summary: {
          en: "Add your customers and start invoicing — I'll show you who brings in the most and who owes you.",
          ar: 'ضيف عملاءك وابدأ تفوترلهم — وأنا هوريك مين بيجيبلك أكتر ومين عليه فلوس.',
        },
        actions: [{ en: 'Add a customer', ar: 'ضيف عميل' }, { en: 'Create an invoice', ar: 'اعمل فاتورة' }],
      },
      expenses: {
        headline: { en: 'No expenses recorded', ar: 'لسه مفيش مصروفات' },
        summary: {
          en: "Record what you spend and I'll break it down by category and flag anything unusual.",
          ar: 'سجّل مصروفاتك وأنا هقسّمهالك حسب النوع وأنبهك لأي حاجة غير طبيعية.',
        },
        actions: [{ en: 'Record an expense', ar: 'سجّل مصروف' }],
      },
      cashflow: {
        headline: { en: 'Nothing to forecast yet', ar: 'لسه مفيش حاجة نتوقعها' },
        summary: {
          en: "Once you send invoices, I'll show what's coming in over the next 90 days and whether you're on solid ground.",
          ar: 'أول ما تبعت فواتير، هوريك اللي جاي في الـ90 يوم الجاية وهل وضعك مستقر.',
        },
        actions: [{ en: 'Create an invoice', ar: 'اعمل فاتورة' }],
      },
      invoices: {
        headline: { en: 'No invoices yet', ar: 'لسه مفيش فواتير' },
        summary: {
          en: "Create your first invoice and I'll track what you billed, what you collected, and what's overdue.",
          ar: 'اعمل أول فاتورة وأنا هتابع اللي فوترته، اللي حصّلته، واللي متأخر.',
        },
        actions: [{ en: 'Create your first invoice', ar: 'اعمل أول فاتورة' }],
      },
    };
    return w[scope] ?? w.invoices;
  }

  /** Deterministic per-scope note from the computed facts (model-off / fallback). */
  static buildScopeFallback(scope: string, facts: any, currency: string, health?: ReturnType<typeof assessHealth>) {
    const m = (n: number) => AiService.money(n, currency);

    if (scope === 'customers') {
      const debtor = (facts.top_debtors ?? [])[0];
      const best = (facts.top_customers ?? [])[0];
      const headline = debtor
        ? { en: `${debtor.name} owes you ${m(debtor.outstanding)}`, ar: `${debtor.name} عليه ${m(debtor.outstanding)}` }
        : { en: 'Your customers at a glance', ar: 'عملاؤك في لمحة' };
      const summary = {
        en: `${best ? `${best.name} is your top customer at ${m(best.invoiced)} billed. ` : ''}${debtor ? `${debtor.name} has the biggest open balance${debtor.oldest_overdue_days > 0 ? ` (${debtor.oldest_overdue_days} days overdue)` : ''} — nudge them first.` : 'No open balances to chase right now.'}`,
        ar: `${best ? `${best.name} أكبر عميل بإجمالي ${m(best.invoiced)}. ` : ''}${debtor ? `${debtor.name} عليه أكبر رصيد مفتوح${debtor.oldest_overdue_days > 0 ? ` (متأخر ${debtor.oldest_overdue_days} يوم)` : ''} — تابعه الأول.` : 'مفيش أرصدة مفتوحة دلوقتي.'}`,
      };
      const actions = debtor ? [{ en: `Send ${debtor.name} a reminder`, ar: `ابعت تذكير لـ ${debtor.name}` }] : [];
      return { headline, summary, actions };
    }

    if (scope === 'expenses') {
      const cats = [...(facts.by_category ?? [])].sort((a: any, b: any) => Number(b.amount) - Number(a.amount));
      const top = cats[0];
      const total = cats.reduce((s: number, c: any) => s + Number(c.amount ?? 0), 0);
      return {
        headline: { en: `You spent ${m(total)}`, ar: `صرفت ${m(total)}` },
        summary: {
          en: top ? `Most of it — ${m(top.amount)} — went to ${top.category}.` : 'No category breakdown available.',
          ar: top ? `أغلبها — ${m(top.amount)} — راح في ${top.category}.` : 'مفيش تفصيل حسب النوع.',
        },
        actions: [{ en: 'Review your spending', ar: 'راجع مصروفاتك' }],
      };
    }

    if (scope === 'cashflow') {
      const f = facts.forecast, burn = facts.burn;
      const top = health?.reasons[0];
      const healthy = !!health && health.verdict === 'healthy';
      // Burn rate alone never earns "healthy": the verdict (net cash, overdue age, collection rate) must agree.
      const position = burn?.burning
        ? { en: "You're spending more than you collect — watch your runway.", ar: 'بتصرف أكتر من اللي بتحصّله — خلي بالك.' }
        : healthy
          ? { en: 'You collect more than you spend — a healthy position.', ar: 'بتحصّل أكتر من اللي بتصرفه — وضع صحي.' }
          : { en: 'You collect more than you spend.', ar: 'بتحصّل أكتر من اللي بتصرفه.' };
      // The headline names the biggest problem when there is one.
      const headline = top
        ? { en: top.en, ar: top.ar }
        : f ? { en: `${m(f.expected_total)} coming in`, ar: `${m(f.expected_total)} جاية إليك` } : { en: 'Your cash flow', ar: 'التدفق النقدي' };
      return {
        headline,
        summary: {
          en: `${f ? `You'll collect about ${m(f.expected_total)} over the next 90 days. ` : ''}${position.en}`,
          ar: `${f ? `متوقع تحصّل حوالي ${m(f.expected_total)} خلال 90 يوم. ` : ''}${position.ar}`,
        },
        actions: health && health.overdue.overdue_amount > 0 ? [{ en: 'Chase overdue invoices', ar: 'تابع الفواتير المتأخرة' }] : [],
      };
    }

    // invoices
    const outstanding = Number(facts.outstanding ?? 0);
    // collection_rate is null when there's no collectible basis — omit the % then.
    const ratePart = facts.collection_rate == null ? '' : ` (${Math.round(Number(facts.collection_rate))}%)`;
    return {
      headline: { en: `You've billed ${m(facts.revenue)}`, ar: `فوترت ${m(facts.revenue)}` },
      summary: {
        en: `You've collected ${m(facts.collected)}${ratePart}. ${outstanding > 0 ? `${m(outstanding)} is still outstanding across ${facts.outstanding_invoice_count} invoice(s).` : 'Everything is collected.'}`,
        ar: `حصّلت ${m(facts.collected)}${ratePart}. ${outstanding > 0 ? `لسه ${m(outstanding)} مستحق على ${facts.outstanding_invoice_count} فاتورة.` : 'كل حاجة اتحصّلت.'}`,
      },
      actions: outstanding > 0 ? [{ en: 'Chase outstanding invoices', ar: 'تابع الفواتير المستحقة' }] : [],
    };
  }

  // ── WhatsApp Reminder Generator ───────────────────────────────────────────

  async whatsAppReminder(token: string, businessId: string, dto: WhatsAppReminderDto) {
    const db = this.supabase.forUser(token);

    const { data: inv, error } = await db
      .from('invoices')
      .select(`
        id, invoice_number, total, amount_paid, due_date, status, currency, public_share_token,
        customer:customers(name, name_ar, phone),
        business:businesses(name, name_ar, phone, instapay_handle, wallet_number)
      `)
      .eq('id', dto.invoiceId)
      .eq('business_id', businessId)
      .maybeSingle();

    if (error || !inv) throw new NotFoundException('Invoice not found.');
    if (inv.status === 'void') throw new BadRequestException('Cannot send a reminder for a voided invoice.');
    if (inv.status === 'paid') throw new BadRequestException('Invoice is already fully paid.');

    const outstanding = Number(inv.total) - Number(inv.amount_paid);
    const lang = dto.language ?? 'ar';
    const isAr = lang === 'ar';

    const customer = (inv.customer as any) ?? {};
    const business = (inv.business as any) ?? {};
    const customerName = isAr ? (customer.name_ar || customer.name) : customer.name;
    const businessName = isAr ? (business.name_ar || business.name) : business.name;
    const dueDate = inv.due_date ?? 'N/A';
    const currency = (inv.currency as any) ?? 'EGP';

    // Build payment methods section
    const paymentLines: string[] = [];
    if (business.instapay_handle) {
      paymentLines.push(isAr
        ? `💳 إنستاباي: ${business.instapay_handle}`
        : `💳 InstaPay: ${business.instapay_handle}`);
    }
    if (business.wallet_number) {
      paymentLines.push(isAr
        ? `📱 فودافون كاش: ${business.wallet_number}`
        : `📱 Vodafone Cash: ${business.wallet_number}`);
    }
    const paymentSection = paymentLines.length
      ? (isAr ? '\n\nطرق الدفع:\n' : '\n\nPayment methods:\n') + paymentLines.join('\n')
      : '';

    const noteSection = dto.note ? `\n\n${dto.note}` : '';

    // Secure public link (token-based, unique per invoice). Only sent/partial/
    // overdue/paid invoices are publicly viewable — never a draft. This is the
    // ONLY correct customer link; never build /pay/<invoice_number> URLs.
    const payUrl = inv.status !== 'draft' && inv.public_share_token
      ? `${this.env.APP_PUBLIC_URL.replace(/\/$/, '')}/i/${inv.public_share_token}`
      : null;
    const linkSection = payUrl ? (isAr ? `\n\n🔗 عرض ودفع الفاتورة: ${payUrl}` : `\n\n🔗 View & pay: ${payUrl}`) : '';

    let message: string;
    if (isAr) {
      const isOverdue = inv.status === 'overdue';
      message = `السلام عليكم ${customerName} 👋

نذكركم بكل احترام بفاتورة رقم *${inv.invoice_number}* من ${businessName}.

💰 المبلغ المتبقي: *${outstanding.toFixed(2)} ${currency}*
📅 تاريخ الاستحقاق: *${dueDate}*${isOverdue ? ' *(متأخرة)*' : ''}${paymentSection}${linkSection}${noteSection}

نقدر تعاملكم الكريم 🙏
للاستفسار، تواصلوا معنا مباشرة.`;
    } else {
      const isOverdue = inv.status === 'overdue';
      message = `Hello ${customerName} 👋

This is a friendly reminder regarding invoice *${inv.invoice_number}* from ${businessName}.

💰 Outstanding: *${outstanding.toFixed(2)} ${currency}*
📅 Due date: *${dueDate}*${isOverdue ? ' *(Overdue)*' : ''}${paymentSection}${linkSection}${noteSection}

Thank you for your business 🙏
Please reach out if you have any questions.`;
    }

    const phone = customer.phone?.replace(/[^0-9]/g, '') ?? null;
    const whatsappUrl = phone
      ? `https://wa.me/${phone.startsWith('0') ? '2' + phone : phone}?text=${encodeURIComponent(message)}`
      : null;

    return {
      invoiceNumber: inv.invoice_number,
      customerName: customer.name,
      outstanding: Number(outstanding.toFixed(2)),
      currency,
      message,
      whatsappUrl,
      payUrl,
      phone: customer.phone ?? null,
    };
  }

  // ── Confirm a pending tool call ───────────────────────────────────────────

  /**
   * Executes a pending proposal through the SAME domain services the screens
   * use (InvoicesService / PaymentsService), under the caller's JWT — so the
   * AI gets no extra powers: same validation, same free-plan limit, same
   * lifecycle rules, same audit trail.
   *
   * The proposal is claimed atomically (pending → executing) first, so a
   * double-tap on Confirm cannot create two invoices.
   */
  async confirm(token: string, userId: string, businessId: string, toolCallId: string) {
    const db = this.supabase.forUser(token);
    const { data: call, error } = await db
      .from('ai_tool_calls')
      .update({ status: 'executing' })
      .eq('id', toolCallId).eq('business_id', businessId).eq('user_id', userId).eq('status', 'pending')
      .gt('expires_at', new Date().toISOString())
      .select('*')
      .maybeSingle();
    if (error) throw dbError(error);
    if (!call) {
      const { data: existing } = await db.from('ai_tool_calls').select('status, expires_at')
        .eq('id', toolCallId).eq('business_id', businessId).eq('user_id', userId).maybeSingle();
      if (existing?.status === 'pending') {
        await db.from('ai_tool_calls').update({ status: 'expired' }).eq('id', toolCallId);
        throw new BadRequestException('This proposal expired. Ask again to get a fresh one.');
      }
      throw new NotFoundException('Proposal not found or already handled.');
    }

    const args = (call.arguments ?? {}) as Record<string, any>;
    try {
      const role = await this.memberRole(db, businessId, userId);
      // Checked for every action: the role may have changed since the proposal was made.
      const known = AiService.allowedActions('owner').includes(call.tool_name);
      if (known && !AiService.allowedActions(role).includes(call.tool_name)) throw new ForbiddenException('Your role cannot run this action.');
      let result: unknown;
      switch (call.tool_name) {
        case 'create_invoice':
          result = await this.executeCreateInvoice(token, userId, businessId, args);
          break;
        case 'record_expense':
          result = await this.payments.createExpense(token, userId, businessId, {
            amount: Number(args.amount),
            category: args.category ?? 'Other',
            description: args.description ?? undefined,
            spentAt: args.spent_at ?? undefined,
          });
          break;
        case 'record_payment': {
          if (!args.invoice_id) throw new BadRequestException(`Invoice ${args.invoice_number ?? ''} was not found.`);
          const res = await this.payments.payInvoice(token, userId, businessId, args.invoice_id, {
            amount: Number(args.amount),
            method: args.method,
            paidAt: args.paid_at ? `${args.paid_at}T12:00:00Z` : undefined,
          });
          result = { payment: res.payment, invoice: res.invoice };
          break;
        }
        case 'create_customer':
          if (!args.name) throw new BadRequestException('Customer name is required.');
          result = await this.customers.create(token, businessId, {
            name: String(args.name),
            ...(args.name_ar  ? { nameAr:  String(args.name_ar)  } : {}),
            ...(args.phone    ? { phone:   String(args.phone)    } : {}),
            ...(args.email    ? { email:   String(args.email)    } : {}),
            ...(args.company  ? { company: String(args.company)  } : {}),
            ...(args.notes    ? { notes:   String(args.notes)    } : {}),
          });
          break;
        case 'void_invoice':
          if (!args.invoice_id) throw new BadRequestException(`Invoice ${String(args.invoice_number ?? '')} was not found.`);
          result = await this.invoices.void(token, userId, businessId, String(args.invoice_id));
          break;
        case 'edit_invoice': {
          if (!args.invoice_id) throw new BadRequestException(`Invoice ${String(args.invoice_number ?? '')} was not found.`);
          const patch: Record<string, unknown> = {};
          if (args.due_date)  patch.dueDate       = String(args.due_date);
          if (args.notes !== null && args.notes !== undefined) patch.notes = String(args.notes);
          if (args.discount !== null && args.discount !== undefined) patch.discountAmount = Number(args.discount);
          if (!Object.keys(patch).length) throw new BadRequestException('Nothing to edit — no fields were provided.');
          result = await this.invoices.update(token, userId, businessId, String(args.invoice_id), patch as any);
          break;
        }
        case 'send_payment_reminder':
          if (!args.invoice_id) throw new BadRequestException(`Invoice ${String(args.invoice_number ?? '')} was not found.`);
          // Owner requirement 22 Dec (A5): the confirmed reminder goes out from the business's own WhatsApp number
          // through the Social Inbox — the same service as POST /invoices/:id/remind. No channel → the old
          // wa.me message for the person to send themselves.
          result = await (async () => {
            const wa = (() => { try { return this.moduleRef?.get(InvoiceWhatsAppService, { strict: false }) ?? null; } catch { return null; } })();
            if (wa) {
              try {
                return await wa.send(token, userId, businessId, String(args.invoice_id), 'reminder', { role: role ?? undefined, actor: 'ai' });
              } catch (e: any) {
                if (e?.getResponse?.()?.code !== 'whatsapp_not_connected') throw e;
              }
            }
            return this.whatsAppReminder(token, businessId, {
              invoiceId: String(args.invoice_id),
              language: (args.language as 'ar' | 'en' | undefined) ?? 'ar',
              note: args.note ? String(args.note) : undefined,
            });
          })();
          break;
        default: {
          if (!this.actions.isAgentAction(call.tool_name)) throw new BadRequestException(`Unknown action: ${call.tool_name}`);
          if (!AiService.allowedActions(role).includes(call.tool_name)) throw new ForbiddenException('Your role cannot run this action.');
          result = await this.actions.execute(token, userId, businessId, call.tool_name, args);
        }
      }

      await db.from('ai_tool_calls').update({
        status: 'executed', result: result as any, executed_at: new Date().toISOString(),
      }).eq('id', toolCallId);
      this.audit.record({
        businessId, userId, action: 'ai.confirm', entity: 'ai_tool_calls', entityId: toolCallId,
        details: { tool: call.tool_name },
      });
      return { id: toolCallId, tool: call.tool_name, executed: true, result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await db.from('ai_tool_calls').update({ status: 'failed', result: { error: message.slice(0, 300) } }).eq('id', toolCallId);
      throw err;
    }
  }

  // ── Reject a pending tool call ────────────────────────────────────────────

  async reject(token: string, userId: string, businessId: string, toolCallId: string) {
    const { data, error } = await this.supabase.forUser(token)
      .from('ai_tool_calls').update({ status: 'rejected' })
      .eq('id', toolCallId).eq('business_id', businessId).eq('user_id', userId).eq('status', 'pending')
      .select('id').maybeSingle();

    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Proposal not found or already handled.');
    return { id: toolCallId, rejected: true };
  }

  // ── Tool executors ────────────────────────────────────────────────────────

  private async executeCreateInvoice(token: string, userId: string, businessId: string, args: Record<string, any>) {
    const items = Array.isArray(args.items) ? args.items : [];
    if (!items.length) throw new BadRequestException('The invoice has no items.');
    if (items.some((i: any) => i.unit_price === null || i.unit_price === undefined)) {
      throw new BadRequestException('A price is missing. Tell Raqimo AI the price and try again.');
    }

    let customerId: string | undefined = args.customer_id ?? undefined;
    if (!customerId && args.new_customer && args.customer_name) {
      // The owner saw "new customer" in the proposal and confirmed it.
      const { data, error } = await this.supabase.forUser(token).from('customers')
        .insert({ business_id: businessId, name: String(args.customer_name).slice(0, 120), code: `C-${randomCode()}` })
        .select('id').single();
      if (error) throw dbError(error);
      customerId = data.id;
    }

    const inv = await this.invoices.create(token, userId, businessId, {
      customerId,
      status: 'sent',
      dueDate: args.due_date ?? undefined,
      discountAmount: args.discount ?? 0,
      notes: args.notes ?? undefined,
      items: items.map((i: any) => ({
        description: String(i.description).slice(0, 300),
        quantity: Number(i.quantity),
        unitPrice: Number(i.unit_price),
      })),
    });
    return { id: inv.id, invoice_number: inv.invoice_number, status: inv.status, total: inv.total, currency: inv.currency };
  }

  // ── Voice / text → invoice draft ──────────────────────────────────────────

  async parseInvoice(token: string, businessId: string, dto: ParseInvoiceDto) {
    const db = this.supabase.forUser(token);

    const [{ data: customers }, { data: products }, { data: business }] = await Promise.all([
      db.from('customers').select('id, code, name, name_ar').eq('business_id', businessId).limit(200),
      db.from('products').select('id, name, name_ar, unit_price').eq('business_id', businessId).eq('is_active', true).limit(200),
      db.from('businesses').select('default_currency, default_vat_rate').eq('id', businessId).maybeSingle(),
    ]);

    const system = [
      'Extract invoice fields from a business owner speaking Egyptian Arabic or English.',
      'Return ONLY a JSON object:',
      '{ "customerName": string|null, "customerId": string|null,',
      '  "items": [{"description":string,"quantity":number,"unitPrice":number|null}],',
      '  "dueDate":"YYYY-MM-DD"|null, "notes":string|null, "confidence":"high"|"medium"|"low" }',
      'Match customerId ONLY against KNOWN CUSTOMERS by name. If uncertain, leave null.',
      'Never invent a price. Use KNOWN PRODUCTS price if item clearly matches, else null.',
      `Today: ${businessToday()}. Resolve relative dates.`,
      `KNOWN CUSTOMERS: ${JSON.stringify(customers ?? [])}`,
      `KNOWN PRODUCTS: ${JSON.stringify(products ?? [])}`,
    ].join('\n');

    // Degraded path: if the agent is not connected or fails at runtime, fall back to
    // a deterministic parse instead of a hard 503. The draft still requires
    // confirmation, so a logged owner can correct it — the feature stays usable
    // when the model is down rather than being entirely unavailable.
    let parsed: Record<string, any>;
    let degraded = false;
    if (!this.enabled) {
      parsed = AiService.fallbackParseInvoice(dto.transcript, (customers ?? []) as any, (products ?? []) as any);
      degraded = true;
    } else {
      try {
        const raw = await this.groqChat(
          [{ role: 'system', content: system }, { role: 'user', content: dto.transcript.slice(0, 1500) }],
          { json: true, maxTokens: 700, meter: { businessId, kind: 'ai_parse_invoice' } },
        );
        try {
          parsed = JSON.parse(raw.content ?? '{}');
        } catch {
          this.logger.warn('parseInvoice: agent returned unparseable JSON — using deterministic fallback.');
          parsed = AiService.fallbackParseInvoice(dto.transcript, (customers ?? []) as any, (products ?? []) as any);
          degraded = true;
        }
      } catch (err) {
        this.logger.warn(`parseInvoice: agent unavailable (${(err as Error).message}) — using deterministic fallback.`);
        parsed = AiService.fallbackParseInvoice(dto.transcript, (customers ?? []) as any, (products ?? []) as any);
        degraded = true;
      }
    }

    const knownIds = new Set((customers ?? []).map((c: any) => c.id));
    const customerId = knownIds.has(parsed.customerId) ? parsed.customerId : null;
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    const cleanItems = items
      .filter((i: any) => typeof i?.description === 'string' && i.description.trim())
      .map((i: any) => ({
        description: String(i.description).slice(0, 300),
        quantity: Number.isFinite(Number(i.quantity)) && Number(i.quantity) > 0 ? Number(i.quantity) : 1,
        // Number(null) is 0: a price the model did not know must be asked for, never sent as free.
        unitPrice: i.unitPrice != null && i.unitPrice !== '' && Number(i.unitPrice) >= 0 ? Number(i.unitPrice) : null,
      }));

    const missing: string[] = [];
    if (!customerId && !parsed.customerName) missing.push('customer');
    if (!customerId && parsed.customerName) missing.push('customer_not_in_list');
    if (!cleanItems.length) missing.push('items');
    if (cleanItems.some((i: any) => i.unitPrice === null)) missing.push('price');

    return {
      requiresConfirmation: true,
      saved: false,
      draft: {
        customerId,
        customerName: parsed.customerName ?? null,
        items: cleanItems,
        dueDate: /^\d{4}-\d{2}-\d{2}$/.test(parsed.dueDate ?? '') ? parsed.dueDate : null,
        notes: typeof parsed.notes === 'string' ? parsed.notes.slice(0, 500) : null,
        currency: business?.default_currency ?? 'EGP',
        vatRate: business?.default_vat_rate ?? 14,
      },
      missingFields: missing,
      confidence: ['high', 'medium', 'low'].includes(parsed.confidence) ? parsed.confidence : 'low',
      degraded,
      source: degraded ? ('fallback' as const) : ('ai' as const),
      transcript: dto.transcript,
    };
  }

  /**
   * Deterministic, model-free invoice parse used when Raqimo AI is unavailable.
   * Matches known customers/products by name appearing in the transcript and
   * otherwise keeps the raw transcript as a single editable line item. Never
   * invents a price — unmatched items come back with a null unitPrice so the
   * owner fills it in on the confirmation screen. Confidence is always 'low'.
   */
  private static fallbackParseInvoice(
    transcript: string,
    customers: Array<{ id: string; name: string; name_ar?: string | null }>,
    products: Array<{ id: string; name: string; name_ar?: string | null; unit_price: number }>,
  ): Record<string, any> {
    const text = (transcript ?? '').trim();
    const lower = text.toLowerCase();

    let customerId: string | null = null;
    let customerName: string | null = null;
    for (const c of customers) {
      const names = [c.name, c.name_ar].filter(Boolean) as string[];
      if (names.some((n) => lower.includes(n.toLowerCase()))) {
        customerId = c.id;
        customerName = c.name;
        break;
      }
    }

    const items: Array<{ description: string; quantity: number; unitPrice: number | null }> = [];
    for (const p of products) {
      const names = [p.name, p.name_ar].filter(Boolean) as string[];
      if (names.some((n) => lower.includes(n.toLowerCase()))) {
        items.push({ description: p.name, quantity: 1, unitPrice: Number(p.unit_price) });
      }
    }
    if (!items.length && text) {
      items.push({ description: text.slice(0, 300), quantity: 1, unitPrice: null });
    }

    return { customerName, customerId, items, dueDate: null, notes: null, confidence: 'low' };
  }
}

function randomCode(): string {
  return Math.random().toString(16).slice(2, 8).toUpperCase().padEnd(6, '0');
}

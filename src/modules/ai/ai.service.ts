import { HttpException, HttpStatus, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { SupabaseService } from '../../supabase/supabase.service';
import { dbError } from '../../common/db/db-error';
import { replyLanguage } from '../../common/language';
import { businessToday } from '../../common/time/business-date';
import { ReportsService } from '../reports/reports.service';
import { AskDto, ListAiHistoryDto } from './ai.dto';
import { AgentClient, AgentStreamError, type AgentRun } from './agent.client';
import { AgentActionsService } from './agent-actions.service';
import { allowedActions, askOptions, DAILY_QUESTIONS } from './ai-policy';
import { askExtras, safeStep, type AskContext, type AskProposal, type AskResponse } from './ask-contract';
import { ASK_DB_TIMEOUT_MS, ConversationStore } from './conversation.store';
import { memberRole } from './member-role';
import type { ChatMessage } from './model-call';
import { prepareProposal } from './proposals/proposal-preparer';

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

  constructor(
    private readonly supabase: SupabaseService,
    private readonly agent: AgentClient,
    private readonly actions: AgentActionsService,
    private readonly conversations: ConversationStore,
  ) {}

  /** Raqimo AI runs in the Python agent service (ai-agent/); this backend gates, stores and executes. */
  get enabled(): boolean { return this.agent.ready(); }

  private async assertWithinDailyAllowance(db: ReturnType<SupabaseService['forUser']>, businessId: string) {
    const [{ data: plan }, { count }] = await Promise.all([
      db.rpc('effective_plan', { p_business_id: businessId }),
      db.from('ai_messages').select('id', { count: 'exact', head: true })
        .eq('business_id', businessId).eq('role', 'user')
        .gte('created_at', new Date(Date.now() - 24 * 3600_000).toISOString()),
    ]);
    const limit = DAILY_QUESTIONS[(plan as string) ?? 'free'] ?? DAILY_QUESTIONS.free;
    if ((count ?? 0) >= limit) {
      throw new HttpException({
        message: `You've reached today's limit of ${limit} Raqimo AI questions for your plan. It refreshes over the next 24 hours.`,
        error: 'ai_daily_limit',
      }, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private static readonly ASK_DEADLINE_S = Number(process.env.AI_ASK_DEADLINE_S) || 24;
  private static readonly STREAM_DEADLINE_S = Number(process.env.AI_STREAM_DEADLINE_S) || 55;

  /**
   * Everything before the model runs: plan allowance, role, conversation, the
   * person's question saved. Throws the normal HTTP errors (429 daily limit,
   * 503 not connected) — for the stream these happen before any byte is sent.
   */
  async beginAsk(token: string, userId: string, businessId: string, dto: AskDto): Promise<AskContext> {
    if (!this.enabled) throw new ServiceUnavailableException('Raqimo AI is not available right now.');
    const period = ReportsService.defaultPeriod(dto.from, dto.to);
    const db = this.supabase.forUser(token, { timeoutMs: ASK_DB_TIMEOUT_MS });
    await this.assertWithinDailyAllowance(db, businessId);
    const [{ data: business }, role] = await Promise.all([
      db.from('businesses').select('name, default_currency').eq('id', businessId).maybeSingle(),
      memberRole(db, businessId, userId),
    ]);
    const currency = business?.default_currency ?? 'EGP';
    const { allowed, agentChoice } = askOptions(dto, role);
    // Facts the owner taught Raqimo (agent_memories, RLS: owner/admin only — others get none).
    const memory = role === 'owner' || role === 'admin' ? await this.conversations.loadMemory(db, businessId) : [];

    const { id: conversationId, history: persistedHistory } = await this.conversations.getOrCreateConversation(
      token, businessId, userId, dto.conversationId, dto.question,
    );
    const recentHistory: ChatMessage[] = persistedHistory.length
      ? persistedHistory.filter((m) => m.role === 'user' || m.role === 'assistant').slice(-12)
      : (dto.history ?? []).slice(-6).map((m) => ({ role: m.role as any, content: m.content.slice(0, 2000) }));

    const question = dto.question.slice(0, 2000);
    await this.conversations.appendMessage(token, conversationId, businessId, { role: 'user', content: question });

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

    await this.conversations.saveMemory(db, businessId, run.memory_updates);
    const proposals: AskProposal[] = [];
    for (const p of (run.proposals ?? []).slice(0, 3)) {
      if (!allowed.includes(p.tool)) continue;
      const args = (p.arguments && typeof p.arguments === 'object' ? p.arguments : {}) as Record<string, unknown>;
      const prepared = this.actions.isAgentAction(p.tool)
        ? await this.actions.prepare(token, businessId, p.tool, args, isAr)
        : await prepareProposal(db, businessId, p.tool, args, currency, isAr);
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
      await this.conversations.appendMessage(token, conversationId, businessId, { role: 'assistant', content: answer });
      return { type: 'answer', answer, period, conversationId, sources: run.tools_used ?? [], ...v2 };
    }

    const proposalText = (run.answer ?? '').trim() || (isAr
      ? 'جهّزت لك التالي للمراجعة. اضغط تأكيد للتنفيذ أو إلغاء.'
      : "I've prepared this for your review. Tap Confirm to run it, or Cancel.");
    await this.conversations.appendMessage(token, conversationId, businessId, {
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
      memberRole(db, businessId, userId),
      db.from('ai_tool_calls').select('id, tool_name, status, created_at, executed_at, arguments')
        .eq('business_id', businessId).order('created_at', { ascending: false }).limit(15),
      db.from('ai_tool_calls').select('status').eq('business_id', businessId).gte('created_at', `${monthStart}T00:00:00+02:00`),
    ]);
    const limit = DAILY_QUESTIONS[(plan as string) ?? 'free'] ?? DAILY_QUESTIONS.free;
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
      allowedActions: allowedActions(role),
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
}

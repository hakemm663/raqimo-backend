import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiTooManyRequestsResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ApiQuery } from '@nestjs/swagger';
import { AiService } from './ai.service';
import { AlertsService } from './audit/alerts.service';
import { BusinessAuditService } from './audit/business-audit.service';
import { ConversationStore } from './conversation.store';
import { InvoiceParser } from './invoice-parser.service';
import { ProposalExecutor } from './proposals/proposal-executor.service';
import { ReminderTextService } from './proposals/reminder-text.service';
import { InsightsService } from './insights/insights.service';
import { AskDto, ListAiHistoryDto, ListConversationsDto, ParseInvoiceDto, RenameConversationDto, WhatsAppReminderDto } from './ai.dto';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Throttle } from '@nestjs/throttler';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';

@ApiTags('ai')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID). Required on business-scoped routes.', required: true })
@Controller('ai')
@UseGuards(BusinessScopeGuard)
@Roles('viewer')
export class AiController {
  constructor(
    private readonly ai: AiService,
    private readonly insights: InsightsService,
    private readonly business: BusinessAuditService,
    private readonly alertList: AlertsService,
    private readonly conversations: ConversationStore,
    private readonly proposals: ProposalExecutor,
    private readonly parser: InvoiceParser,
    private readonly reminders: ReminderTextService,
  ) {}

  /**
   * Ranked, plain-language, bilingual CFO insights derived from the owner's REAL
   * data (invoices, payments, expenses, customers, trends). Pure Postgres + a
   * deterministic engine — no LLM call. This single engine feeds the Home
   * "smart tips" card and (later) push notifications, so the client renders it
   * 1:1 and does no analysis of its own.
   */
  @ApiOperation({
    summary: 'Get ranked bilingual CFO insights for the Home screen (roles: owner, admin, accountant, viewer). Pure data — no LLM. Empty list = calm state.',
  })
  @ApiQuery({ name: 'limit', required: false, description: 'Max insights to return (default 3).' })
  @ApiOkResponse({
    description: 'Ranked insights',
    schema: {
      example: {
        generatedAt: '2026-09-28T10:00:00.000Z',
        count: 2,
        insights: [
          {
            id: 'overdue_invoices', severity: 'high', tone: 'urgent',
            title: { en: '3 invoices are overdue', ar: '3 فواتير متأخرة' },
            body: { en: 'A quick reminder could bring in EGP 7,120.', ar: 'تذكير بسيط ممكن يرجّعلك 7,120 EGP.' },
            action: { type: 'invoice' },
            metric: { key: 'overdue_amount', value: 7120, currency: 'EGP' },
          },
        ],
      },
    },
  })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Get('insights')
  @Roles('owner', 'admin', 'accountant', 'viewer')
  getInsights(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query('limit') limit?: string) {
    const n = limit ? Math.max(0, Math.min(10, parseInt(limit, 10) || 3)) : 3;
    return this.insights.insights(u.accessToken, b, n);
  }

  /**
   * Raqimo AI Executive Financial Audit — a short, plain-language, bilingual
   * business-health narrative. the model phrases the numbers Postgres computed (never
   * does math); always returns content via a deterministic fallback if the model
   * is unavailable, so the card never gets stuck loading.
   */
  @ApiOperation({
    summary: 'AI executive financial audit — bilingual health narrative + ranked actions (roles: owner, admin, accountant, viewer). Grounded in DB figures; the verdict (healthy | needs_attention | at_risk) and its reasons are computed in code from net cash, overdue receivables and collection rate, and cap what the model may say. Deterministic fallback when the model is off.',
  })
  @ApiOkResponse({
    description: 'Executive audit',
    schema: {
      example: {
        source: 'ai', generatedAt: '2026-09-28T10:00:00.000Z',
        headline: { en: 'A healthy month — you kept EGP 38,618', ar: 'شهر صحي — احتفظت بـ 38,618 EGP' },
        summary: { en: "You've collected 87% of what you billed and you're owed EGP 9,120 across 1 invoice.", ar: '...' },
        actions: [{ en: 'Nudge Fatma Amer for EGP 7,120', ar: '...' }],
        verdict: 'needs_attention',
        reasons: [{ code: 'late_receivables', severity: 'needs_attention', en: 'EGP 7,120 is more than 30 days late', ar: '...' }],
        insights: [],
      },
    },
  })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Get('audit')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Roles('owner', 'admin', 'accountant', 'viewer')
  audit(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.business.executiveAudit(u.accessToken, b);
  }

  /**
   * Raqimo Intelligence on ANY screen. One reusable endpoint: Postgres computes
   * the numbers for the requested scope, the model phrases a short bilingual CFO note
   * grounded only in those numbers. Deterministic fallback when the model is off,
   * and a warm welcome for a screen with no data yet — so no card ever gets stuck.
   */
  @ApiOperation({
    summary: 'AI analysis for one screen — bilingual headline + summary + actions (roles: owner, admin, accountant, viewer). Grounded in DB figures; deterministic fallback; welcome state for new users.',
  })
  @ApiQuery({ name: 'scope', required: false, enum: ['overview', 'customers', 'expenses', 'cashflow', 'invoices'], description: 'Which screen to analyse (default: overview → executive audit).' })
  @ApiOkResponse({
    description: 'Screen analysis',
    schema: {
      example: {
        source: 'ai', scope: 'customers', generatedAt: '2026-09-28T10:00:00.000Z',
        headline: { en: 'Fatma Amer owes you EGP 7,120', ar: 'فاطمة عامر عليها 7,120 EGP' },
        summary: { en: 'John Appleseed is your top customer at EGP 36,366 billed. Fatma has the biggest open balance — nudge her first.', ar: '...' },
        actions: [{ en: 'Send Fatma Amer a reminder', ar: '...' }],
      },
    },
  })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Get('analyze')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Roles('owner', 'admin', 'accountant', 'viewer')
  analyze(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query('scope') scope?: string) {
    return this.business.screenAnalysis(u.accessToken, b, scope);
  }

  @Get('hub')
  @ApiOperation({ summary: 'Agents Hub: connection, daily allowance, month AI cost, allowed actions and recent actions' })
  @Roles('owner', 'admin', 'accountant', 'sales', 'viewer')
  hub(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.ai.hub(u.accessToken, u.id, b);
  }

  @ApiOperation({ summary: 'Check whether Raqimo AI is connected' })
  @ApiOkResponse({ description: 'AI feature flag' })
  @Get('status')
  status() {
    return { enabled: this.ai.enabled };
  }

  /**
   * Chat with the AI accountant. Answers are grounded in DB aggregates.
   * If the question implies creating or recording something, the AI calls a
   * tool and returns a proposal (type:'proposal') instead of text. The user
   * must confirm it via POST /ai/confirm/:id before anything is saved.
   */
  @ApiOperation({
    summary: 'Ask the AI accountant a question (roles: owner, admin, accountant, sales, viewer). A proposal response requires POST /ai/confirm/:id. v2 adds runId, language, steps, citations, reasoning, suggestions, usage (docs/ai-agent-contract.md).',
  })
  @ApiOkResponse({
    description: 'Text answer or a pending proposal, with the run trace',
    schema: {
      example: {
        type: 'answer', answer: 'Rent was your biggest expense this month at EGP 12,000.', conversationId: 'uuid',
        period: { from: '2026-12-01', to: '2026-12-21' }, sources: ['list_expenses'],
        runId: 'uuid', language: 'en',
        steps: [
          { id: 's1', kind: 'read', tool: 'list_expenses', label: 'Reading your expenses', status: 'done', startedAt: '2026-12-21T10:00:00.000Z', durationMs: 420, input: { from: '2026-12-01', to: '2026-12-21' }, summary: '12 expenses found' },
          { id: 's2', kind: 'answer', label: 'Writing the answer', status: 'done', startedAt: '2026-12-21T10:00:00.500Z', durationMs: 900 },
        ],
        citations: [{ id: 'page:/app/expenses', tool: 'list_expenses', title: 'Expenses', href: '/app/expenses' }],
        reasoning: { text: 'Need this month\'s expenses, then rank them.', durationMs: 1300 },
        suggestions: ['How does that compare to last month?'],
        usage: { inputTokens: 5200, outputTokens: 180, totalTokens: 5380, contextWindow: 131072, model: 'openai/gpt-oss-120b' },
      },
    },
  })
  @ApiForbiddenResponse({ description: 'Insufficient role or business not in scope' })
  @ApiBadRequestResponse({ description: 'Invalid request body' })
  @ApiTooManyRequestsResponse({ description: 'Rate limit or the plan\'s daily AI allowance reached (code ai_daily_limit)' })
  @Post('ask')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @Roles('owner', 'admin', 'accountant', 'sales', 'viewer')
  ask(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: AskDto, @Req() req: Request) {
    return this.ai.ask(u.accessToken, u.id, b, dto, (req as any).requestId);
  }

  /**
   * The same ask as Server-Sent Events, so the chat shows each step as it
   * happens. POST (the question is a body), so this writes the event stream to
   * the raw response instead of @Sse() (GET-only). Same auth, roles, throttle,
   * daily allowance and metering as /ai/ask. Errors before the stream starts
   * are normal HTTP errors; after it starts, one `error` event.
   */
  @ApiOperation({
    summary: 'Ask Raqimo AI with a live trace — Server-Sent Events (roles: owner, admin, accountant, sales, viewer). Events: run, step, reasoning, answer, proposal, done, error. `done` carries the full /ai/ask body.',
  })
  @ApiProduces('text/event-stream')
  @ApiOkResponse({
    description: 'text/event-stream',
    schema: {
      type: 'string',
      example: 'event: run\ndata: {"runId":"uuid","language":"en"}\n\n'
        + 'event: step\ndata: {"id":"s1","kind":"read","tool":"list_expenses","label":"Reading your expenses","status":"running","startedAt":"…","durationMs":0}\n\n'
        + 'event: step\ndata: {"id":"s1",…,"status":"done","summary":"12 expenses found"}\n\n'
        + 'event: answer\ndata: {"delta":"Rent was your biggest expense…"}\n\n'
        + 'event: done\ndata: {…same body as POST /ai/ask…}\n\n',
    },
  })
  @ApiForbiddenResponse({ description: 'Insufficient role or business not in scope' })
  @ApiBadRequestResponse({ description: 'Invalid request body' })
  @ApiTooManyRequestsResponse({ description: 'Rate limit or the plan\'s daily AI allowance reached (code ai_daily_limit)' })
  @Post('ask/stream')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @Roles('owner', 'admin', 'accountant', 'sales', 'viewer')
  async askStream(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: AskDto, @Req() req: Request, @Res() res: Response) {
    const requestId = (req as any).requestId as string | undefined;
    // Allowance, role, conversation — thrown errors here are normal JSON HTTP errors.
    const ctx = await this.ai.beginAsk(u.accessToken, u.id, b, dto);

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const closed = new AbortController();
    res.on('close', () => closed.abort());
    const send = (event: string, data: unknown) => {
      if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    // Comment frames keep proxies from closing a quiet connection while the model thinks.
    const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15_000);
    try {
      await this.ai.streamAsk(ctx, send, { signal: closed.signal, requestId });
    } finally {
      clearInterval(ping);
      if (!res.writableEnded) res.end();
    }
  }

  /**
   * Turn speech or typed text into an invoice DRAFT.
   * Returns requiresConfirmation: true and saves nothing.
   * The client shows the draft, user edits and confirms, then calls POST /invoices.
   */
  @ApiOperation({
    summary: 'Parse natural language into an invoice draft (roles: owner, admin, accountant). Saves nothing — client must call POST /invoices to finalise.',
  })
  @ApiOkResponse({ description: 'Invoice draft with requiresConfirmation: true' })
  @ApiForbiddenResponse({ description: 'Insufficient role or business not in scope' })
  @ApiBadRequestResponse({ description: 'Invalid request body' })
  @Post('parse-invoice')
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @Roles('owner', 'admin', 'accountant')
  parseInvoice(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: ParseInvoiceDto) {
    return this.parser.parseInvoice(u.accessToken, b, dto);
  }

  /**
   * Execute a pending AI-proposed action (invoice, expense, or payment).
   * The action runs under the caller's JWT so RLS applies as if they had
   * typed the request themselves.
   */
  @ApiOperation({
    summary: 'Confirm and execute a pending AI proposal (roles: owner, admin, accountant)',
  })
  @ApiOkResponse({ description: 'The created entity returned from the executed proposal' })
  @ApiNotFoundResponse({ description: 'Proposal not found or already executed' })
  @ApiForbiddenResponse({ description: 'Insufficient role or business not in scope' })
  @Post('confirm/:id')
  @Roles('owner', 'admin', 'accountant', 'sales')
  confirm(
    @CurrentUser() u: AuthUser,
    @BusinessId() b: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.proposals.confirm(u.accessToken, u.id, b, id);
  }

  /**
   * Cancel a pending AI proposal without executing it.
   */
  @ApiOperation({
    summary: 'Reject and discard a pending AI proposal without executing it (roles: owner, admin, accountant, viewer)',
  })
  @ApiOkResponse({ description: 'Proposal cancelled' })
  @ApiNotFoundResponse({ description: 'Proposal not found' })
  @Post('reject/:id')
  @Roles('owner', 'admin', 'accountant', 'sales', 'viewer')
  reject(
    @CurrentUser() u: AuthUser,
    @BusinessId() b: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.proposals.reject(u.accessToken, u.id, b, id);
  }

  /**
   * Smart CFO alerts: overdue invoices, cash flow warning, VAT deadlines, low collection.
   * Pure Postgres — no AI model call, always fast and always correct.
   */
  @ApiOperation({
    summary: 'Get smart CFO alerts (overdue invoices, cash flow, VAT deadlines) — pure Postgres, no AI call (roles: owner, admin, accountant, viewer)',
  })
  @ApiOkResponse({ description: 'List of actionable alerts' })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @ApiOperation({ summary: "The caller's most recent AI conversation (last 24h) — text turns only — so chat survives reloads and device switches" })
  @ApiOkResponse({ description: '{ conversationId, messages: [{ id, role, content, createdAt }] }' })
  @Get('conversations/latest')
  @Roles('owner', 'admin', 'accountant', 'sales', 'viewer')
  latestConversation(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.conversations.latestConversation(u.accessToken, u.id, b);
  }

  @ApiOperation({ summary: "The caller's AI conversations in this business, newest activity first — powers the chat history list" })
  @ApiOkResponse({ description: '{ conversations: [{ id, title, createdAt, updatedAt }] }' })
  @Get('conversations')
  @Roles('owner', 'admin', 'accountant', 'sales', 'viewer')
  listConversations(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() dto: ListConversationsDto) {
    return this.conversations.listConversations(u.accessToken, u.id, b, dto);
  }

  @ApiOperation({ summary: 'One of the caller\'s conversations: its text turns, oldest first' })
  @ApiOkResponse({ description: '{ conversationId, title, messages: [{ id, role, content, createdAt }] }' })
  @ApiNotFoundResponse({ description: 'Not the caller\'s conversation' })
  @Get('conversations/:id')
  @Roles('owner', 'admin', 'accountant', 'sales', 'viewer')
  getConversation(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.conversations.getConversation(u.accessToken, u.id, b, id);
  }

  @ApiOperation({ summary: 'Rename one of the caller\'s conversations' })
  @Patch('conversations/:id')
  @Roles('owner', 'admin', 'accountant', 'sales', 'viewer')
  renameConversation(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: RenameConversationDto) {
    return this.conversations.renameConversation(u.accessToken, u.id, b, id, dto.title);
  }

  @ApiOperation({ summary: 'Delete one of the caller\'s conversations and its messages' })
  @Delete('conversations/:id')
  @Roles('owner', 'admin', 'accountant', 'sales', 'viewer')
  deleteConversation(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.conversations.deleteConversation(u.accessToken, u.id, b, id);
  }

  @Get('alerts')
  @Roles('owner', 'admin', 'accountant', 'viewer')
  alerts(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.alertList.alerts(u.accessToken, b);
  }

  @ApiOperation({ summary: 'Paginated list of AI proposal history (roles: owner, admin, accountant, viewer).' })
  @ApiQuery({ name: 'status', required: false, description: 'Filter by status: pending|executing|executed|failed|expired|rejected' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false, description: 'Max 100, default 20' })
  @ApiOkResponse({ description: 'Paginated ai_tool_calls' })
  @Get('history')
  @Roles('owner', 'admin', 'accountant', 'viewer')
  history(
    @CurrentUser() u: AuthUser,
    @BusinessId() b: string,
    @Query() dto: ListAiHistoryDto,
  ) {
    return this.ai.listHistory(u.accessToken, b, dto);
  }

  /**
   * Generate a WhatsApp payment reminder message for an invoice.
   * Returns the message text and a wa.me deep link.
   */
  @ApiOperation({
    summary: 'Generate a WhatsApp payment reminder message and wa.me link for an invoice (roles: owner, admin, accountant)',
  })
  @ApiOkResponse({ description: 'Message text and wa.me deep link' })
  @ApiNotFoundResponse({ description: 'Invoice not found' })
  @ApiForbiddenResponse({ description: 'Insufficient role or business not in scope' })
  @Post('whatsapp-reminder')
  @Roles('owner', 'admin', 'accountant')
  whatsAppReminder(
    @CurrentUser() u: AuthUser,
    @BusinessId() b: string,
    @Body() dto: WhatsAppReminderDto,
  ) {
    return this.reminders.whatsAppReminder(u.accessToken, b, dto);
  }
}

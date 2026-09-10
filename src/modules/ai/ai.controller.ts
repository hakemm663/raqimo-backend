import { Body, Controller, Get, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { AiService } from './ai.service';
import { AskDto, ParseInvoiceDto, WhatsAppReminderDto } from './ai.dto';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';

@Controller('ai')
@UseGuards(BusinessScopeGuard)
export class AiController {
  constructor(private readonly ai: AiService) {}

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
  @Post('ask')
  @Roles('owner', 'admin', 'accountant', 'viewer')
  ask(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: AskDto) {
    return this.ai.ask(u.accessToken, u.id, b, dto);
  }

  /**
   * Turn speech or typed text into an invoice DRAFT.
   * Returns requiresConfirmation: true and saves nothing.
   * The client shows the draft, user edits and confirms, then calls POST /invoices.
   */
  @Post('parse-invoice')
  @Roles('owner', 'admin', 'accountant')
  parseInvoice(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: ParseInvoiceDto) {
    return this.ai.parseInvoice(u.accessToken, b, dto);
  }

  /**
   * Execute a pending AI-proposed action (invoice, expense, or payment).
   * The action runs under the caller's JWT so RLS applies as if they had
   * typed the request themselves.
   */
  @Post('confirm/:id')
  @Roles('owner', 'admin', 'accountant')
  confirm(
    @CurrentUser() u: AuthUser,
    @BusinessId() b: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.ai.confirm(u.accessToken, u.id, b, id);
  }

  /**
   * Cancel a pending AI proposal without executing it.
   */
  @Post('reject/:id')
  @Roles('owner', 'admin', 'accountant', 'viewer')
  reject(
    @CurrentUser() u: AuthUser,
    @BusinessId() b: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.ai.reject(u.accessToken, u.id, b, id);
  }

  /**
   * Smart CFO alerts: overdue invoices, cash flow warning, VAT deadlines, low collection.
   * Pure Postgres — no AI model call, always fast and always correct.
   */
  @Get('alerts')
  @Roles('owner', 'admin', 'accountant', 'viewer')
  alerts(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.ai.alerts(u.accessToken, b);
  }

  /**
   * Generate a WhatsApp payment reminder message for an invoice.
   * Returns the message text and a wa.me deep link.
   */
  @Post('whatsapp-reminder')
  @Roles('owner', 'admin', 'accountant')
  whatsAppReminder(
    @CurrentUser() u: AuthUser,
    @BusinessId() b: string,
    @Body() dto: WhatsAppReminderDto,
  ) {
    return this.ai.whatsAppReminder(u.accessToken, b, dto);
  }
}

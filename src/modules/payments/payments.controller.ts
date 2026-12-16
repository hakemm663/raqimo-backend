import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { PaymentsService } from './payments.service';
import { ReceiptsService } from './receipts.service';
import { Throttle } from '@nestjs/throttler';
import { CreateExpenseDto, CreatePaymentDto, ListExpensesDto, ListPaymentsDto, PayInvoiceDto, ReceiptCompleteDto, ReceiptScanDto, ReceiptUploadUrlDto, UpdateExpenseDto, UpdatePaymentDto } from './payments.dto';
import { Roles } from '../../common/decorators/roles.decorator';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';

@ApiTags('payments', 'expenses')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID). Required on business-scoped routes.', required: true })
@Controller()
@UseGuards(BusinessScopeGuard)
@Roles('viewer', 'sales')
export class PaymentsController {
  constructor(private readonly svc: PaymentsService, private readonly receipts: ReceiptsService) {}

  @ApiOperation({ summary: 'List payment records with optional invoice / date filters and pagination' })
  @ApiOkResponse({ description: 'Paginated list of payment records', schema: { example: { data: [{ id: 'uuid', invoice_id: 'uuid', amount: 500, currency: 'EGP', method: 'bank_transfer', reference: null, paid_at: '2026-09-01', business_id: 'uuid' }], pagination: { total: 1, limit: 25, offset: 0 } } } })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Get('payments') listPayments(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListPaymentsDto) {
    return this.svc.listPayments(u.accessToken, b, q);
  }

  @ApiOperation({ summary: 'Record a payment (optionally linked to an invoice)' })
  @ApiCreatedResponse({ description: 'Newly created payment record' })
  @ApiBadRequestResponse({ description: 'Validation error' })
  @Roles('owner', 'admin', 'accountant')
  @Post('payments') createPayment(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreatePaymentDto) {
    return this.svc.createPayment(u.accessToken, u.id, b, dto);
  }

  @ApiOperation({ summary: 'Mark an invoice paid (full or partial) with method + optional scheduled remainder installment' })
  @ApiCreatedResponse({ description: '{ payment, invoice, remainder } — remainder is the scheduled installment if a partial payment was made' })
  @ApiBadRequestResponse({ description: 'Overpayment, draft/void invoice, or validation error' })
  @ApiNotFoundResponse({ description: 'Invoice not found' })
  @Roles('owner', 'admin', 'accountant')
  @Post('invoices/:invoiceId/pay')
  payInvoice(@CurrentUser() u: AuthUser, @BusinessId() b: string,
             @Param('invoiceId', ParseUUIDPipe) invoiceId: string, @Body() dto: PayInvoiceDto) {
    return this.svc.payInvoice(u.accessToken, u.id, b, invoiceId, dto);
  }

  @ApiOperation({ summary: 'List scheduled remainders / installments (all, or for one invoice via ?invoiceId=)' })
  @ApiOkResponse({ description: '{ data: [{ id, invoice_id, seq, due_date, amount, status, note, invoice }] }' })
  @Get('installments')
  listInstallments(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                   @Query('invoiceId', new ParseUUIDPipe({ optional: true })) invoiceId?: string) {
    return this.svc.listInstallments(u.accessToken, b, invoiceId);
  }

  @ApiOperation({ summary: 'Update a payment record' })
  @ApiOkResponse({ description: 'Updated payment record' })
  @ApiNotFoundResponse({ description: 'Payment not found' })
  @ApiBadRequestResponse({ description: 'Validation error' })
  @Roles('owner', 'admin', 'accountant')
  @Patch('payments/:id') updatePayment(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdatePaymentDto) {
    return this.svc.updatePayment(u.accessToken, u.id, b, id, dto);
  }

  @ApiOperation({ summary: 'Delete a payment record' })
  @ApiOkResponse({ description: '{ id, deleted: true }' })
  @ApiNotFoundResponse({ description: 'Payment not found' })
  @Roles('owner', 'admin', 'accountant')
  @Delete('payments/:id') deletePayment(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.deletePayment(u.accessToken, u.id, b, id);
  }

  @ApiOperation({ summary: 'List expense records with optional category / date filters and pagination' })
  @ApiOkResponse({
    description: 'Paginated list of expense records',
    schema: {
      example: {
        data: [{ id: 'uuid', business_id: 'uuid', category: 'Office supplies', description: 'Printer paper', amount: 250, currency: 'EGP', spent_at: '2026-09-01', receipt_url: null, created_by: 'uuid' }],
        pagination: { total: 1, limit: 25, offset: 0 },
      },
    },
  })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Roles('viewer')
  @Get('expenses') listExpenses(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListExpensesDto) {
    return this.svc.listExpenses(u.accessToken, b, q);
  }

  @ApiOperation({ summary: 'Expense categories this business has used, most used first' })
  @Roles('viewer')
  @Get('expenses/categories') expenseCategories(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.svc.expenseCategories(u.accessToken, b);
  }

  @ApiOperation({ summary: 'Record a new business expense' })
  @ApiCreatedResponse({ description: 'Newly created expense record' })
  @ApiBadRequestResponse({ description: 'Validation error' })
  @Roles('owner', 'admin', 'accountant')
  @Post('expenses') createExpense(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateExpenseDto) {
    return this.svc.createExpense(u.accessToken, u.id, b, dto);
  }

  @ApiOperation({ summary: 'Update an expense record' })
  @ApiOkResponse({ description: 'Updated expense record' })
  @ApiNotFoundResponse({ description: 'Expense not found' })
  @ApiBadRequestResponse({ description: 'Validation error' })
  @Roles('owner', 'admin', 'accountant')
  @Patch('expenses/:id') updateExpense(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateExpenseDto) {
    return this.svc.updateExpense(u.accessToken, u.id, b, id, dto);
  }

  @ApiOperation({ summary: 'Delete an expense record' })
  @ApiOkResponse({ description: '{ id, deleted: true }' })
  @ApiNotFoundResponse({ description: 'Expense not found' })
  @Roles('owner', 'admin', 'accountant')
  @Delete('expenses/:id') deleteExpense(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.deleteExpense(u.accessToken, u.id, b, id);
  }

  // ─── Receipts ─────────────────────────────────────────────────────────

  @ApiOperation({ summary: 'Read a receipt photo into a DRAFT expense (amount, date, category). Saves nothing.' })
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('expenses/receipt/scan') scanReceipt(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: ReceiptScanDto) {
    return this.receipts.scan(u.accessToken, b, dto);
  }

  @ApiOperation({ summary: 'Signed upload URL for an expense receipt (private storage)' })
  @Roles('owner', 'admin', 'accountant')
  @Post('expenses/:id/receipt/upload-url') receiptUploadUrl(@CurrentUser() u: AuthUser, @BusinessId() b: string,
      @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReceiptUploadUrlDto) {
    return this.receipts.uploadUrl(u.accessToken, b, id, dto);
  }

  @ApiOperation({ summary: 'Attach an uploaded receipt to the expense' })
  @Roles('owner', 'admin', 'accountant')
  @Post('expenses/:id/receipt/complete') receiptComplete(@CurrentUser() u: AuthUser, @BusinessId() b: string,
      @Param('id', ParseUUIDPipe) id: string, @Body() dto: ReceiptCompleteDto) {
    return this.receipts.complete(u.accessToken, u.id, b, id, dto);
  }

  @ApiOperation({ summary: '5-minute signed URL to view the receipt' })
  @Roles('viewer')
  @Get('expenses/:id/receipt/url') receiptUrl(@CurrentUser() u: AuthUser, @BusinessId() b: string,
      @Param('id', ParseUUIDPipe) id: string) {
    return this.receipts.viewUrl(u.accessToken, b, id);
  }

  @ApiOperation({ summary: 'Remove the receipt from the expense' })
  @Roles('owner', 'admin', 'accountant')
  @Delete('expenses/:id/receipt') receiptDelete(@CurrentUser() u: AuthUser, @BusinessId() b: string,
      @Param('id', ParseUUIDPipe) id: string) {
    return this.receipts.remove(u.accessToken, u.id, b, id);
  }
}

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
import { CreateExpenseDto, CreatePaymentDto, ListExpensesDto, ListPaymentsDto, UpdateExpenseDto, UpdatePaymentDto } from './payments.dto';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';

@ApiTags('payments', 'expenses')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID). Required on business-scoped routes.', required: true })
@Controller()
@UseGuards(BusinessScopeGuard)
export class PaymentsController {
  constructor(private readonly svc: PaymentsService) {}

  @ApiOperation({ summary: 'List payment records with optional invoice / date filters and pagination' })
  @ApiOkResponse({ description: 'Paginated list of payment records', schema: { example: { data: [{ id: 'uuid', invoice_id: 'uuid', amount: 500, currency: 'EGP', method: 'bank_transfer', reference: null, paid_at: '2026-09-01', business_id: 'uuid' }], pagination: { total: 1, limit: 25, offset: 0 } } } })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Get('payments') listPayments(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListPaymentsDto) {
    return this.svc.listPayments(u.accessToken, b, q);
  }

  @ApiOperation({ summary: 'Record a payment (optionally linked to an invoice)' })
  @ApiCreatedResponse({ description: 'Newly created payment record' })
  @ApiBadRequestResponse({ description: 'Validation error' })
  @Post('payments') createPayment(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreatePaymentDto) {
    return this.svc.createPayment(u.accessToken, u.id, b, dto);
  }

  @ApiOperation({ summary: 'Update a payment record' })
  @ApiOkResponse({ description: 'Updated payment record' })
  @ApiNotFoundResponse({ description: 'Payment not found' })
  @ApiBadRequestResponse({ description: 'Validation error' })
  @Patch('payments/:id') updatePayment(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdatePaymentDto) {
    return this.svc.updatePayment(u.accessToken, b, id, dto);
  }

  @ApiOperation({ summary: 'Delete a payment record' })
  @ApiOkResponse({ description: '{ id, deleted: true }' })
  @ApiNotFoundResponse({ description: 'Payment not found' })
  @Delete('payments/:id') deletePayment(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.deletePayment(u.accessToken, b, id);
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
  @Get('expenses') listExpenses(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListExpensesDto) {
    return this.svc.listExpenses(u.accessToken, b, q);
  }

  @ApiOperation({ summary: 'Record a new business expense' })
  @ApiCreatedResponse({ description: 'Newly created expense record' })
  @ApiBadRequestResponse({ description: 'Validation error' })
  @Post('expenses') createExpense(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateExpenseDto) {
    return this.svc.createExpense(u.accessToken, u.id, b, dto);
  }

  @ApiOperation({ summary: 'Update an expense record' })
  @ApiOkResponse({ description: 'Updated expense record' })
  @ApiNotFoundResponse({ description: 'Expense not found' })
  @ApiBadRequestResponse({ description: 'Validation error' })
  @Patch('expenses/:id') updateExpense(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateExpenseDto) {
    return this.svc.updateExpense(u.accessToken, b, id, dto);
  }

  @ApiOperation({ summary: 'Delete an expense record' })
  @ApiOkResponse({ description: '{ id, deleted: true }' })
  @ApiNotFoundResponse({ description: 'Expense not found' })
  @Delete('expenses/:id') deleteExpense(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.deleteExpense(u.accessToken, b, id);
  }
}

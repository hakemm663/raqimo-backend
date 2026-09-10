import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { CreateExpenseDto, CreatePaymentDto, ListExpensesDto, ListPaymentsDto, UpdateExpenseDto, UpdatePaymentDto } from './payments.dto';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';

@Controller()
@UseGuards(BusinessScopeGuard)
export class PaymentsController {
  constructor(private readonly svc: PaymentsService) {}

  @Get('payments') listPayments(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListPaymentsDto) {
    return this.svc.listPayments(u.accessToken, b, q);
  }
  @Post('payments') createPayment(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreatePaymentDto) {
    return this.svc.createPayment(u.accessToken, u.id, b, dto);
  }
  @Patch('payments/:id') updatePayment(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdatePaymentDto) {
    return this.svc.updatePayment(u.accessToken, b, id, dto);
  }
  @Delete('payments/:id') deletePayment(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.deletePayment(u.accessToken, b, id);
  }

  @Get('expenses') listExpenses(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListExpensesDto) {
    return this.svc.listExpenses(u.accessToken, b, q);
  }
  @Post('expenses') createExpense(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateExpenseDto) {
    return this.svc.createExpense(u.accessToken, u.id, b, dto);
  }
  @Patch('expenses/:id') updateExpense(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateExpenseDto) {
    return this.svc.updateExpense(u.accessToken, b, id, dto);
  }
  @Delete('expenses/:id') deleteExpense(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.svc.deleteExpense(u.accessToken, b, id);
  }
}

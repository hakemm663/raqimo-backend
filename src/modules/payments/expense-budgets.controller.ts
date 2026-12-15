import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { ExpenseBudgetsService } from './expense-budgets.service';
import { BudgetStatusQueryDto, CreateBudgetDto, UpdateBudgetDto } from './expense-budgets.dto';

const ID = new ParseUUIDPipe();

/** Expense budgets. Read: owner, admin, accountant, viewer. Write: owner, admin, accountant (RLS mirrors this). */
@ApiTags('expenses')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('expense-budgets')
@UseGuards(BusinessScopeGuard)
@Roles('owner', 'admin', 'accountant', 'viewer')
export class ExpenseBudgetsController {
  constructor(private readonly budgets: ExpenseBudgetsService) {}

  @ApiOperation({ summary: 'Budgets for a month: spent, remaining, %, forecast, status; plus spending with no budget' })
  @Get() status(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: BudgetStatusQueryDto) {
    return this.budgets.status(u.accessToken, b, q.month);
  }
  @ApiOperation({ summary: 'Add a monthly budget for a category (or all spending when category is empty)' })
  @Roles('owner', 'admin', 'accountant')
  @Post() create(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateBudgetDto) {
    return this.budgets.create(u.accessToken, b, dto);
  }
  @Roles('owner', 'admin', 'accountant')
  @Patch(':id') update(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: UpdateBudgetDto) {
    return this.budgets.update(u.accessToken, b, id, dto);
  }
  @Roles('owner', 'admin', 'accountant')
  @Delete(':id') remove(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.budgets.remove(u.accessToken, b, id);
  }
}

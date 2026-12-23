import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { CreateRecurringExpenseDto, UpdateRecurringExpenseDto } from './recurring-expenses.dto';
import { RecurringExpensesService } from './recurring-expenses.service';

const ID = new ParseUUIDPipe();

/** Regular costs. Read: owner, admin, accountant, viewer. Write: owner, admin, accountant (RLS mirrors this). */
@ApiTags('payments')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('recurring-expenses')
@UseGuards(BusinessScopeGuard)
@Roles('owner', 'admin', 'accountant', 'viewer')
export class RecurringExpensesController {
  constructor(private readonly costs: RecurringExpensesService) {}

  @ApiOperation({ summary: 'Regular costs, next due first, with what they add up to in a month' })
  @Get() list(@CurrentUser() u: AuthUser, @BusinessId() b: string) { return this.costs.list(u.accessToken, b); }

  @ApiOperation({ summary: 'Add a regular cost. Periods already due are recorded as expenses straight away' })
  @Roles('owner', 'admin', 'accountant')
  @Post() create(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateRecurringExpenseDto) { return this.costs.create(u.accessToken, b, dto); }

  @ApiOperation({ summary: 'Edit, pause or resume (paused periods are never recorded)' })
  @Roles('owner', 'admin', 'accountant')
  @Patch(':id') update(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: UpdateRecurringExpenseDto) {
    return this.costs.update(u.accessToken, b, id, dto);
  }

  @ApiOperation({ summary: 'Delete a regular cost (recorded expenses stay)' })
  @Roles('owner', 'admin', 'accountant')
  @Delete(':id') remove(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) { return this.costs.remove(u.accessToken, b, id); }
}

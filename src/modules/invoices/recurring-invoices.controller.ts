import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { RecurringInvoicesService } from './recurring-invoices.service';
import { CreateRecurringInvoiceDto, ListRecurringInvoicesDto, UpdateRecurringInvoiceDto } from './recurring-invoices.dto';

const ID = new ParseUUIDPipe();

/** Recurring invoices. Read: owner, admin, accountant, viewer. Write: owner, admin, accountant (RLS mirrors this). */
@ApiTags('invoices')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('recurring-invoices')
@UseGuards(BusinessScopeGuard)
@Roles('owner', 'admin', 'accountant', 'viewer')
export class RecurringInvoicesController {
  constructor(private readonly recurring: RecurringInvoicesService) {}

  @ApiOperation({ summary: 'Recurring invoice schedules, next run first' })
  @Get() list(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListRecurringInvoicesDto) {
    return this.recurring.list(u.accessToken, b, q);
  }
  @ApiOperation({ summary: 'One schedule with the invoices it issued (latest 24)' })
  @Get(':id') get(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.recurring.get(u.accessToken, b, id);
  }
  @ApiOperation({ summary: 'Create a schedule; the first invoice is issued on startDate (today or later) by the daily job' })
  @Roles('owner', 'admin', 'accountant')
  @Post() create(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateRecurringInvoiceDto) {
    return this.recurring.create(u.accessToken, b, dto);
  }
  @ApiOperation({ summary: 'Edit, pause (status=paused) or resume (status=active, no back-fill)' })
  @Roles('owner', 'admin', 'accountant')
  @Patch(':id') update(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: UpdateRecurringInvoiceDto) {
    return this.recurring.update(u.accessToken, b, id, dto);
  }
  @ApiOperation({ summary: 'Delete a schedule (issued invoices stay)' })
  @Roles('owner', 'admin', 'accountant')
  @Delete(':id') remove(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.recurring.remove(u.accessToken, b, id);
  }
}

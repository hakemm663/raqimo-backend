import { Body, Controller, Get, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { InvoiceRemindersService } from './invoice-reminders.service';
import { ListRemindersDto, ReminderSettingsDto } from './invoice-reminders.dto';

/** Automatic payment reminders. Read: owner, admin, accountant, viewer. Settings: owner, admin, accountant. */
@ApiTags('invoices')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('invoice-reminders')
@UseGuards(BusinessScopeGuard)
@Roles('owner', 'admin', 'accountant', 'viewer')
export class InvoiceRemindersController {
  constructor(private readonly reminders: InvoiceRemindersService) {}

  @ApiOperation({ summary: 'Reminder settings (defaults when never saved: off, email, days -3/0/3/7/14)' })
  @Get('settings') settings(@CurrentUser() u: AuthUser, @BusinessId() b: string) { return this.reminders.getSettings(u.accessToken, b); }

  @ApiOperation({ summary: 'Turn reminders on/off, pick days, channels and the WhatsApp number + approved template' })
  @Roles('owner', 'admin', 'accountant')
  @Put('settings') save(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: ReminderSettingsDto) {
    return this.reminders.putSettings(u.accessToken, b, dto);
  }

  @ApiOperation({ summary: 'Reminder log, newest first (sent / failed / skipped with the reason)' })
  @Get() list(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListRemindersDto) { return this.reminders.list(u.accessToken, b, q); }
}

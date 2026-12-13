import { UseInterceptors } from '@nestjs/common';
import { PushFlushInterceptor } from '../notifications/push-flush.interceptor';
import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { HrService } from './hr.service';
import { ClockDto, CreateLeaveDto, DecideLeaveDto, ListAttendanceDto, ListLeaveDto, HrDocUploadDto, HrDocViewDto } from './hr.dto';

const ID = new ParseUUIDPipe();

/** Every team member clocks in/out and requests leave; owner/admin see the team and decide. */
@ApiTags('hr')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('hr')
@UseGuards(BusinessScopeGuard)
@UseInterceptors(PushFlushInterceptor)
@Roles('viewer', 'sales', 'courier', 'staff')
export class HrController {
  constructor(private readonly hr: HrService) {}

  @ApiOperation({ summary: "Caller's attendance today: not_started | on_shift | done, worked minutes, geofence" })
  @Get('attendance/today') today(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.hr.today(u.accessToken, u.id, b);
  }
  @ApiOperation({ summary: 'Clock in (time and geofence are stamped by the server)' })
  @Post('attendance/clock-in') clockIn(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: ClockDto) {
    return this.hr.clockIn(u.accessToken, u.id, b, dto);
  }
  @Post('attendance/clock-out') clockOut(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.hr.clockOut(u.accessToken, u.id, b);
  }
  @ApiOperation({ summary: 'Attendance history (own rows; owner/admin see the team)' })
  @ApiOperation({ summary: "Today's check-in positions of the team (live map). Owner/admin." })
  @Roles('admin')
  @Get('team-locations') teamLocations(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.hr.teamLocations(u.accessToken, b);
  }

  @Get('attendance') list(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListAttendanceDto) {
    return this.hr.list(u.accessToken, b, q);
  }

  @Get('leave') listLeave(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListLeaveDto) {
    return this.hr.listLeave(u.accessToken, u.id, b, q);
  }
  @Post('leave') requestLeave(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateLeaveDto) {
    return this.hr.requestLeave(u.accessToken, u.id, b, dto);
  }
  @Roles('admin')
  @Post('leave/:id/decision') decide(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: DecideLeaveDto) {
    return this.hr.decideLeave(u.accessToken, b, id, dto);
  }
  @Post('leave/:id/cancel') cancel(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.hr.cancelLeave(u.accessToken, b, id);
  }

  @ApiOperation({ summary: 'Signed upload URL for an employee document (PDF contract, ID). Owner/admin.' })
  @Roles('admin')
  @Post('documents/upload-url') docUploadUrl(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: HrDocUploadDto) {
    return this.hr.documentUploadUrl(u.accessToken, b, dto);
  }

  @ApiOperation({ summary: '5-minute signed URL to view an employee document. Owner/admin, or the employee for their own files (storage RLS).' })
  @Post('documents/view-url') docViewUrl(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: HrDocViewDto) {
    return this.hr.documentViewUrl(u.accessToken, b, dto);
  }
}

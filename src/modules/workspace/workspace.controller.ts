import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { BusinessRole, Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { WorkspaceService } from './workspace.service';
import { DayService } from './day.service';
import { ListEventsDto, SaveCollectionDto, UpdateWorkspaceDto } from './workspace.dto';

@ApiTags('workspace')
@ApiBearerAuth('supabase-jwt')
@Controller('workspace')
export class WorkspacePresetsController {
  constructor(private readonly ws: WorkspaceService) {}

  @ApiOperation({ summary: 'Business types, modules, per-type presets and per-role module access' })
  @Get('presets') presets() { return this.ws.presets(); }
}

@ApiTags('workspace')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('workspace')
@UseGuards(BusinessScopeGuard)
@Roles('viewer', 'sales', 'courier', 'staff')
export class WorkspaceController {
  constructor(private readonly ws: WorkspaceService, private readonly days: DayService) {}

  @ApiOperation({ summary: "The caller's role, the business's modules, and which modules this person can open/edit — drives the role-based UI" })
  @Get('context') context(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Req() req: { businessRole: BusinessRole }) {
    return this.ws.context(u.accessToken, u.id, b, req.businessRole);
  }

  @ApiOperation({ summary: 'Set business type (applies its module preset), modules, and the attendance geofence' })
  @Roles('owner', 'admin')
  @Patch('profile') update(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: UpdateWorkspaceDto) {
    return this.ws.update(u.accessToken, b, dto);
  }

  @ApiOperation({ summary: '"My day" counters for the caller (tasks, deliveries, deals, orders, stock, leave)' })
  @Get('today') today(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Req() req: { businessRole: BusinessRole }) {
    return this.ws.today(u.accessToken, u.id, b, req.businessRole);
  }

  @ApiOperation({ summary: "The app's first screen in one call, shaped by business type and role: tiles, quick actions, what needs attention, and where an employee stands now (clock, next stop, next task, till)" })
  @Get('day') day(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Req() req: { businessRole: BusinessRole }) {
    return this.days.day(u.accessToken, u.id, b, req.businessRole);
  }

  @ApiOperation({ summary: 'Business activity feed' })
  @Get('events') events(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListEventsDto) {
    return this.ws.events(u.accessToken, b, q);
  }

  @ApiOperation({ summary: 'The module collections this caller may read (per-collection roles, G2) with versions' })
  @Get('state') state(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Req() req: { businessRole: BusinessRole }) {
    return this.ws.state(u.accessToken, b, req.businessRole);
  }

  @ApiOperation({ summary: 'Save one module collection. Send the version you loaded; 409 if someone saved first; 403 collection_forbidden if your role may not save it.' })
  @Roles('accountant', 'sales', 'staff', 'courier')
  @Put('state/:collection') save(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('collection') c: string, @Body() dto: SaveCollectionDto,
       @Req() req: { businessRole: BusinessRole }) {
    return this.ws.saveCollection(u.accessToken, b, c, dto, req.businessRole);
  }

  @ApiOperation({ summary: 'Personalized onboarding checklist — derived from live DB state, not a stored percentage.' })
  @Get('onboarding-steps') onboardingSteps(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.ws.onboardingSteps(u.accessToken, b);
  }

  @ApiOperation({ summary: 'Mark an onboarding step as skipped (owner/admin only).' })
  @Roles('owner', 'admin')
  @Post('onboarding-steps/:key/skip') skipStep(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('key') key: string) {
    return this.ws.skipStep(u.accessToken, b, key);
  }

  @ApiOperation({ summary: 'Un-skip an onboarding step (owner/admin only).' })
  @Roles('owner', 'admin')
  @Delete('onboarding-steps/:key/skip') unskipStep(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('key') key: string) {
    return this.ws.unskipStep(u.accessToken, b, key);
  }
}

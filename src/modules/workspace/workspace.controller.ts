import { Body, Controller, Get, Patch, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { BusinessRole, Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { WorkspaceService } from './workspace.service';
import { ListEventsDto, UpdateWorkspaceDto } from './workspace.dto';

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
  constructor(private readonly ws: WorkspaceService) {}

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

  @ApiOperation({ summary: 'Business activity feed' })
  @Get('events') events(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListEventsDto) {
    return this.ws.events(u.accessToken, b, q);
  }
}

import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { TeamService } from './team.service';
import { ChangeRoleDto, InviteMemberDto } from './team.dto';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';

@Controller('team')
@UseGuards(BusinessScopeGuard)
export class TeamController {
  constructor(private readonly team: TeamService) {}

  @Get()
  list(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.team.list(u.accessToken, b);
  }

  @Post('invite')
  @Roles('owner', 'admin')
  invite(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: InviteMemberDto) {
    return this.team.invite(u.accessToken, b, u.id, dto);
  }

  @Patch(':userId/role')
  @Roles('owner', 'admin')
  changeRole(
    @CurrentUser() u: AuthUser,
    @BusinessId() b: string,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: ChangeRoleDto,
  ) {
    return this.team.changeRole(u.accessToken, b, u.id, userId, dto);
  }

  @Delete(':userId')
  @Roles('owner', 'admin')
  remove(
    @CurrentUser() u: AuthUser,
    @BusinessId() b: string,
    @Param('userId', ParseUUIDPipe) userId: string,
  ) {
    return this.team.removeMember(u.accessToken, b, u.id, userId);
  }
}

import { UseInterceptors } from '@nestjs/common';
import { PushFlushInterceptor } from '../notifications/push-flush.interceptor';
import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCreatedResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { TeamService } from './team.service';
import { ChangeRoleDto, UpdateMemberProfileDto, CreateEmployeeDto, InviteMemberDto } from './team.dto';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';

@ApiTags('team')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID). Required on business-scoped routes.', required: true })
@Controller('team')
@UseGuards(BusinessScopeGuard)
@UseInterceptors(PushFlushInterceptor)
export class TeamController {
  constructor(private readonly team: TeamService) {}

  @ApiOperation({ summary: 'List all team members and their roles for the business' })
  @ApiOkResponse({ description: 'Array of business_members rows with user details and role' })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Get()
  list(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.team.list(u.accessToken, b);
  }

  @ApiOperation({ summary: 'Invite a new member by email (roles: owner, admin). Creates a Supabase invitation.' })
  @ApiOkResponse({ description: 'Invitation sent — { invited: true, email }' })
  @ApiBadRequestResponse({ description: 'Invalid email or user already a member' })
  @ApiForbiddenResponse({ description: 'Insufficient role or business not in scope' })
  @Post('invite')
  @Roles('owner', 'admin')
  invite(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: InviteMemberDto) {
    return this.team.invite(u.accessToken, b, u.id, dto);
  }

  @ApiOperation({ summary: 'Create an employee account (roles: owner, admin). New e-mails get a Supabase invitation to set a password; existing users are added directly.' })
  @ApiCreatedResponse({ description: '{ userId, role, email, fullName, accountCreated, invitationSent, message }' })
  @ApiBadRequestResponse({ description: 'Invalid input or the invitation e-mail could not be sent' })
  @ApiForbiddenResponse({ description: 'Insufficient role or business not in scope' })
  @Post('employees')
  @Roles('owner', 'admin')
  createEmployee(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateEmployeeDto) {
    return this.team.createEmployee(u.accessToken, b, u.id, dto);
  }

  @ApiOperation({ summary: 'Change the role of an existing team member (roles: owner, admin). Cannot demote self.' })
  @ApiOkResponse({ description: 'Updated member record with new role' })
  @ApiNotFoundResponse({ description: 'Member not found in this business' })
  @ApiBadRequestResponse({ description: 'Cannot change your own role' })
  @ApiForbiddenResponse({ description: 'Insufficient role or business not in scope' })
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

  @ApiOperation({ summary: "Edit a member's name / job title (roles: owner, admin)." })
  @Patch(':userId/profile')
  @Roles('owner', 'admin')
  updateProfile(
    @CurrentUser() u: AuthUser,
    @BusinessId() b: string,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: UpdateMemberProfileDto,
  ) {
    return this.team.updateMemberProfile(u.accessToken, b, u.id, userId, dto);
  }

  @ApiOperation({ summary: 'Remove a team member from the business (roles: owner, admin). Cannot remove self.' })
  @ApiOkResponse({ description: '{ userId, removed: true }' })
  @ApiNotFoundResponse({ description: 'Member not found in this business' })
  @ApiBadRequestResponse({ description: 'Cannot remove yourself from the business' })
  @ApiForbiddenResponse({ description: 'Insufficient role or business not in scope' })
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

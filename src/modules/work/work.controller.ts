import { UseInterceptors } from '@nestjs/common';
import { PushFlushInterceptor } from '../notifications/push-flush.interceptor';
import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { WorkService } from './work.service';
import { CreateProjectDto, CreateTaskDto, ListProjectsDto, ListTasksDto, UpdateProjectDto, UpdateTaskDto } from './work.dto';

const ID = new ParseUUIDPipe();
const EVERYONE = ['viewer', 'sales', 'courier', 'staff'] as const;

/** Projects (managers plan) and tasks (everyone works their own; RLS scopes rows). */
@ApiTags('work')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('work')
@UseGuards(BusinessScopeGuard)
@UseInterceptors(PushFlushInterceptor)
@Roles(...EVERYONE)
export class WorkController {
  constructor(private readonly work: WorkService) {}

  @ApiOperation({ summary: 'List projects with task progress' })
  @Roles('viewer', 'sales', 'staff')
  @Get('projects') listProjects(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListProjectsDto) {
    return this.work.listProjects(u.accessToken, b, q);
  }
  @Roles('viewer', 'sales', 'staff')
  @Get('projects/:id') getProject(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.work.getProject(u.accessToken, b, id);
  }
  @Roles('admin')
  @Post('projects') createProject(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateProjectDto) {
    return this.work.createProject(u.accessToken, b, dto);
  }
  @Roles('admin')
  @Patch('projects/:id') updateProject(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: UpdateProjectDto) {
    return this.work.updateProject(u.accessToken, b, id, dto);
  }
  @Roles('admin')
  @Delete('projects/:id') removeProject(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.work.removeProject(u.accessToken, b, id);
  }

  @ApiOperation({ summary: 'List tasks. assignee=me for "My tasks"; due=open|overdue|today|all' })
  @Get('tasks') listTasks(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListTasksDto) {
    return this.work.listTasks(u.accessToken, u.id, b, q);
  }
  @Get('tasks/:id') getTask(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.work.getTask(u.accessToken, b, id);
  }
  @ApiOperation({ summary: 'Create a task. Employees may only create tasks for themselves.' })
  @Post('tasks') createTask(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateTaskDto) {
    return this.work.createTask(u.accessToken, u.id, b, dto);
  }
  @ApiOperation({ summary: 'Update a task. Assignees can move status; managers can change everything.' })
  @Patch('tasks/:id') updateTask(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: UpdateTaskDto) {
    return this.work.updateTask(u.accessToken, b, id, dto);
  }
  @Roles('admin')
  @Delete('tasks/:id') removeTask(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.work.removeTask(u.accessToken, b, id);
  }
}

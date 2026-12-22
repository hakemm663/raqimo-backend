import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PushFlushInterceptor } from '../notifications/push-flush.interceptor';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { ListQueryDto } from '../../common/dto/list-query.dto';
import { WorkService } from './work.service';
import { TaskTemplatesService } from './task-templates.service';
import { SmartAssignService } from './smart-assign.service';
import { SupabaseService } from '../../supabase/supabase.service';
import { AssignSmartDto, AssignSuggestDto, CreateTaskTemplateDto, ListTaskTemplatesDto, UpdateTaskTemplateDto } from './task-templates.dto';
import {
  AttachmentUploadUrlDto, CalendarQueryDto, CreateAttachmentDto, CreateCommentDto, CreateMilestoneDto, CreateProjectDto,
  CreateTaskDto, DependencyDto, ListProjectsDto, ListTasksDto, MoveTaskDto, ProjectMemberDto, TimelineQueryDto,
  UpdateCommentDto, UpdateMilestoneDto, UpdateProjectDto, UpdateTaskDto,
} from './work.dto';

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
  constructor(
    private readonly work: WorkService,
    private readonly templates: TaskTemplatesService,
    private readonly assign: SmartAssignService,
    private readonly supabase: SupabaseService,
  ) {}

  // ── Task templates (onboarding checklists run by the automation) ───────────
  @ApiOperation({ summary: 'Task templates (onboarding checklists). trigger=deal_won|invoice_paid|manual' })
  @Roles('viewer', 'sales', 'staff')
  @Get('task-templates') listTemplates(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListTaskTemplatesDto) {
    return this.templates.list(u.accessToken, b, q);
  }
  @ApiOperation({ summary: "Add the business type's default onboarding templates that are missing (idempotent by name)" })
  @Roles('admin')
  @Post('task-templates/seed-defaults') seedTemplates(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.templates.seedDefaults(u.accessToken, u.id, b);
  }
  @Roles('viewer', 'sales', 'staff')
  @Get('task-templates/:id') getTemplate(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.templates.get(u.accessToken, b, id);
  }
  @Roles('admin')
  @Post('task-templates') createTemplate(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateTaskTemplateDto) {
    return this.templates.create(u.accessToken, u.id, b, dto);
  }
  @Roles('admin')
  @Patch('task-templates/:id') updateTemplate(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: UpdateTaskTemplateDto) {
    return this.templates.update(u.accessToken, u.id, b, id, dto);
  }
  @Roles('admin')
  @Delete('task-templates/:id') removeTemplate(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.templates.remove(u.accessToken, u.id, b, id);
  }

  // ── Smart assignment ────────────────────────────────────────────────────────
  @ApiOperation({ summary: 'Who should do it: role/job-title match, not on leave, lightest load (open + 2 x overdue)' })
  @Roles('viewer', 'sales')
  @Get('assign/suggest') suggestAssignee(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: AssignSuggestDto) {
    return this.assign.suggest(this.supabase.forUser(u.accessToken), b, q.role);
  }
  @ApiOperation({ summary: 'Assign a task to the best-fit team member for a role (falls back to the owner)' })
  @Roles('admin')
  @Post('tasks/:id/assign-smart') assignSmart(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: AssignSmartDto) {
    return this.assign.assignTask(u.accessToken, u.id, b, id, dto.role, dto.excludeUserId);
  }

  // ── Feeds ───────────────────────────────────────────────────────────────────
  @ApiOperation({ summary: 'Tasks home: counts, my work, projects at risk, upcoming milestones' })
  @Get('overview') overview(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.work.overview(u.accessToken, b);
  }
  @ApiOperation({ summary: 'Calendar: tasks, milestones, CRM follow-ups and meetings between from and to (≤ 93 days)' })
  @Get('calendar') calendar(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: CalendarQueryDto) {
    return this.work.calendar(u.accessToken, b, q);
  }
  @ApiOperation({ summary: 'Timeline (Gantt): projects, dated tasks, milestones, dependencies (≤ 366 days)' })
  @Get('timeline') timeline(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: TimelineQueryDto) {
    return this.work.timeline(u.accessToken, b, q);
  }
  @ApiOperation({ summary: 'Workload per team member: active, overdue, estimated hours this week, on leave' })
  @Roles('viewer', 'sales')
  @Get('workload') workload(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.work.workload(u.accessToken, b);
  }
  @ApiOperation({ summary: 'One-time import of the old workspace JSON (projects, milestones, tasks, comments). Idempotent.' })
  @Roles('admin')
  @Post('import') importWorkspace(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.work.importWorkspace(u.accessToken, b);
  }

  // ── Projects ────────────────────────────────────────────────────────────────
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
  @ApiOperation({ summary: 'Add (or change the role of) a project member' })
  @Roles('admin')
  @Post('projects/:id/members') addMember(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: ProjectMemberDto) {
    return this.work.addProjectMember(u.accessToken, b, id, dto);
  }
  @Roles('admin')
  @Delete('projects/:id/members/:userId') removeMember(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Param('userId', ID) userId: string) {
    return this.work.removeProjectMember(u.accessToken, b, id, userId);
  }

  // ── Milestones ──────────────────────────────────────────────────────────────
  @Roles('viewer', 'sales', 'staff')
  @Get('projects/:id/milestones') listMilestones(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.work.listMilestones(u.accessToken, b, id);
  }
  @Roles('admin')
  @Post('projects/:id/milestones') createMilestone(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: CreateMilestoneDto) {
    return this.work.createMilestone(u.accessToken, b, id, dto);
  }
  @Roles('admin')
  @Patch('milestones/:id') updateMilestone(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: UpdateMilestoneDto) {
    return this.work.updateMilestone(u.accessToken, b, id, dto);
  }
  @Roles('admin')
  @Delete('milestones/:id') removeMilestone(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.work.removeMilestone(u.accessToken, b, id);
  }

  // ── Tasks ───────────────────────────────────────────────────────────────────
  @ApiOperation({ summary: 'List tasks. assignee=me for "My tasks"; due=open|overdue|today|week|all; parentTaskId=top for top-level' })
  @Get('tasks') listTasks(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListTasksDto) {
    return this.work.listTasks(u.accessToken, u.id, b, q);
  }
  @ApiOperation({ summary: 'One task with subtasks, blocked_by, blocking and related' })
  @Get('tasks/:id') getTask(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.work.getTask(u.accessToken, b, id);
  }
  @ApiOperation({ summary: 'Create a task. Employees may only create tasks for themselves.' })
  @Post('tasks') createTask(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateTaskDto) {
    return this.work.createTask(u.accessToken, u.id, b, dto);
  }
  @ApiOperation({ summary: 'Update a task. Assignees can move status/time; managers can change everything.' })
  @Patch('tasks/:id') updateTask(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: UpdateTaskDto) {
    return this.work.updateTask(u.accessToken, b, id, dto);
  }
  @ApiOperation({ summary: 'Board drag-and-drop: move to a column (status) at a 0-based index' })
  @Post('tasks/:id/move') moveTask(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: MoveTaskDto) {
    return this.work.moveTask(u.accessToken, b, id, dto);
  }
  @Roles('admin')
  @Delete('tasks/:id') removeTask(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.work.removeTask(u.accessToken, b, id);
  }

  // ── Dependencies ────────────────────────────────────────────────────────────
  @ApiOperation({ summary: 'This task is blocked by (kind=blocks) or related to (kind=relates) another task. 409 task_dependency_cycle.' })
  @Post('tasks/:id/dependencies') addDependency(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: DependencyDto) {
    return this.work.addDependency(u.accessToken, b, id, dto);
  }
  @Delete('tasks/:id/dependencies/:dependsOnId') removeDependency(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Param('dependsOnId', ID) dependsOnId: string) {
    return this.work.removeDependency(u.accessToken, b, id, dependsOnId);
  }

  // ── Comments ────────────────────────────────────────────────────────────────
  @Get('tasks/:id/comments') listComments(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Query() q: ListQueryDto) {
    return this.work.listComments(u.accessToken, b, id, q.limit, q.offset);
  }
  @ApiOperation({ summary: 'Comment on a task; mentions (user ids) are notified' })
  @Post('tasks/:id/comments') addComment(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: CreateCommentDto) {
    return this.work.addComment(u.accessToken, u.id, b, id, dto);
  }
  @ApiOperation({ summary: 'Edit your own comment' })
  @Patch('comments/:id') updateComment(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: UpdateCommentDto) {
    return this.work.updateComment(u.accessToken, b, id, dto);
  }
  @ApiOperation({ summary: 'Delete your own comment (managers: any)' })
  @Delete('comments/:id') removeComment(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.work.removeComment(u.accessToken, b, id);
  }

  // ── Attachments ─────────────────────────────────────────────────────────────
  @ApiOperation({ summary: 'Step 1: signed upload URL for a task file (private bucket task-files, ≤ 25 MB)' })
  @Post('tasks/:id/attachments/upload-url') uploadUrl(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: AttachmentUploadUrlDto) {
    return this.work.attachmentUploadUrl(u.accessToken, b, id, dto);
  }
  @ApiOperation({ summary: 'Step 2: register the uploaded file on the task' })
  @Post('tasks/:id/attachments') addAttachment(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: CreateAttachmentDto) {
    return this.work.addAttachment(u.accessToken, b, id, dto);
  }
  @Get('tasks/:id/attachments') listAttachments(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.work.listAttachments(u.accessToken, b, id);
  }
  @ApiOperation({ summary: '5-minute signed download URL' })
  @Get('attachments/:id/url') attachmentUrl(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.work.attachmentUrl(u.accessToken, b, id);
  }
  @Delete('attachments/:id') removeAttachment(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.work.removeAttachment(u.accessToken, b, id);
  }
}

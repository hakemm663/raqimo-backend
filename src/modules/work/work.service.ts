import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { SupabaseService } from '../../supabase/supabase.service';
import { TableRepo, toColumns } from '../../common/db/table-repo';
import { dbError } from '../../common/db/db-error';
import { addDays, businessToday } from '../../common/time/business-date';
import {
  ATTACHMENT_TYPES, AttachmentUploadUrlDto, CalendarQueryDto, CreateAttachmentDto, CreateCommentDto, CreateMilestoneDto,
  CreateProjectDto, CreateTaskDto, DependencyDto, ListProjectsDto, ListTasksDto, MoveTaskDto, ProjectMemberDto,
  TimelineQueryDto, UpdateCommentDto, UpdateMilestoneDto, UpdateProjectDto, UpdateTaskDto,
} from './work.dto';

const BUCKET = 'task-files';
const CLOSED = '(done,cancelled)';
const PROJECT_COLS = {
  name: 'name', description: 'description', customerId: 'customer_id', companyId: 'company_id', dealId: 'deal_id',
  ownerUserId: 'owner_user_id', status: 'status', priority: 'priority', color: 'color', boardTemplate: 'board_template',
  budget: 'budget', startDate: 'start_date', dueDate: 'due_date', tags: 'tags',
} as const;
const TASK_COLS = {
  title: 'title', description: 'description', status: 'status', priority: 'priority', projectId: 'project_id',
  parentTaskId: 'parent_task_id', dealId: 'deal_id', customerId: 'customer_id', companyId: 'company_id',
  assigneeUserId: 'assignee_user_id', startDate: 'start_date', dueDate: 'due_date', estimateMinutes: 'estimate_minutes',
  actualMinutes: 'actual_minutes', position: 'position', tags: 'tags',
} as const;
const MILESTONE_COLS = { title: 'title', dueDate: 'due_date', status: 'status' } as const;
const TASK_SELECT = '*, project:projects(id, name, color), customer:customers(id, name), company:companies(id, name)';
const PROJECT_SELECT = '*, customer:customers(id, name), company:companies(id, name), members:project_members(user_id, role)';

/** Tags: trimmed, de-duplicated, empty ones dropped. */
function cleanTags<T extends { tags?: string[] }>(dto: T): T {
  if (dto.tags) dto.tags = [...new Set(dto.tags.map((t) => t.trim()).filter(Boolean))];
  return dto;
}
/** "Saturday" week (Egyptian business week) containing `day`. */
export function weekStart(day: string): string {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 = Sunday … 6 = Saturday
  return addDays(day, -((dow + 1) % 7));
}

/**
 * Projects, tasks, milestones, comments, attachments, dependencies and the
 * board/calendar/timeline/workload feeds. Everything runs through the caller's
 * JWT: RLS decides who sees and changes what (employees: their own tasks).
 */
@Injectable()
export class WorkService {
  constructor(private readonly supabase: SupabaseService) {}

  private db(t: string) { return this.supabase.forUser(t); }
  private repo(t: string, b: string, table: string, notFound: string) { return new TableRepo(this.db(t), table, b, notFound); }
  private projects(t: string, b: string) { return this.repo(t, b, 'projects', 'Project not found.'); }
  private tasks(t: string, b: string) { return this.repo(t, b, 'tasks', 'Task not found.'); }
  private async rpc<T = any>(t: string, fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.db(t).rpc(fn, args);
    if (error) throw dbError(error);
    return data as T;
  }

  // ── Projects ────────────────────────────────────────────────────────────────
  async listProjects(token: string, b: string, q: ListProjectsDto) {
    const page = await this.projects(token, b).list({
      select: PROJECT_SELECT,
      eq: { status: q.status, customer_id: q.customerId },
      search: { raw: q.search, columns: ['name'] },
      order: { column: 'updated_at', ascending: false },
      limit: q.limit, offset: q.offset,
    });
    // Progress = done / (all − cancelled), per project on this page.
    const ids = page.data.map((p: any) => p.id);
    if (ids.length) {
      const { data, error } = await this.db(token).from('tasks').select('project_id, status')
        .eq('business_id', b).in('project_id', ids);
      if (error) throw dbError(error);
      const agg = new Map<string, { total: number; done: number }>();
      for (const t of data ?? []) {
        if (t.status === 'cancelled') continue;
        const a = agg.get(t.project_id) ?? { total: 0, done: 0 };
        a.total += 1; if (t.status === 'done') a.done += 1; agg.set(t.project_id, a);
      }
      page.data = page.data.map((p: any) => {
        const a = agg.get(p.id) ?? { total: 0, done: 0 };
        return { ...p, task_count: a.total, done_count: a.done, progress: a.total ? Math.round((a.done / a.total) * 100) : 0 };
      });
    }
    return page;
  }
  getProject(token: string, b: string, id: string) { return this.projects(token, b).get(id, PROJECT_SELECT); }
  createProject(token: string, b: string, dto: CreateProjectDto) {
    return this.projects(token, b).insert(toColumns(cleanTags(dto), PROJECT_COLS), PROJECT_SELECT);
  }
  updateProject(token: string, b: string, id: string, dto: UpdateProjectDto) {
    return this.projects(token, b).update(id, toColumns(cleanTags(dto), PROJECT_COLS), PROJECT_SELECT);
  }
  removeProject(token: string, b: string, id: string) { return this.projects(token, b).remove(id); }

  async addProjectMember(token: string, b: string, projectId: string, dto: ProjectMemberDto) {
    await this.projects(token, b).get(projectId, 'id');
    const { data, error } = await this.db(token).from('project_members')
      .upsert({ business_id: b, project_id: projectId, user_id: dto.userId, role: dto.role ?? 'member' }, { onConflict: 'project_id,user_id' })
      .select('project_id, user_id, role, added_at').single();
    if (error) throw dbError(error);
    return data;
  }
  async removeProjectMember(token: string, b: string, projectId: string, userId: string) {
    const { data, error } = await this.db(token).from('project_members').delete()
      .eq('business_id', b).eq('project_id', projectId).eq('user_id', userId).select('user_id');
    if (error) throw dbError(error);
    if (!data?.length) throw new NotFoundException('That person is not on this project.');
    return { projectId, userId, deleted: true };
  }

  // ── Milestones ──────────────────────────────────────────────────────────────
  private milestones(t: string, b: string) { return this.repo(t, b, 'project_milestones', 'Milestone not found.'); }
  listMilestones(token: string, b: string, projectId: string) {
    return this.milestones(token, b).list({ eq: { project_id: projectId }, order: { column: 'due_date' }, limit: 100 });
  }
  async createMilestone(token: string, b: string, projectId: string, dto: CreateMilestoneDto) {
    await this.projects(token, b).get(projectId, 'id');
    return this.milestones(token, b).insert({ project_id: projectId, ...toColumns(dto, MILESTONE_COLS) });
  }
  updateMilestone(token: string, b: string, id: string, dto: UpdateMilestoneDto) {
    return this.milestones(token, b).update(id, toColumns(dto, MILESTONE_COLS));
  }
  removeMilestone(token: string, b: string, id: string) { return this.milestones(token, b).remove(id); }

  // ── Tasks ───────────────────────────────────────────────────────────────────
  listTasks(token: string, userId: string, b: string, q: ListTasksDto) {
    const today = businessToday();
    const ws = weekStart(today);
    return this.tasks(token, b).list({
      select: TASK_SELECT,
      eq: {
        status: q.status, priority: q.priority, project_id: q.projectId,
        assignee_user_id: q.assignee === 'me' ? userId : q.assigneeUserId,
        parent_task_id: q.parentTaskId === 'top' ? null : q.parentTaskId,
      },
      search: { raw: q.search, columns: ['title', 'description'] },
      refine: (x) => {
        if (q.tag) x = x.contains('tags', [q.tag.trim()]);
        if (q.dueFrom) x = x.gte('due_date', q.dueFrom);
        if (q.dueTo) x = x.lte('due_date', q.dueTo);
        switch (q.due) {
          case 'overdue': return x.not('status', 'in', CLOSED).lt('due_date', today);
          case 'today': return x.not('status', 'in', CLOSED).eq('due_date', today);
          case 'week': return x.not('status', 'in', CLOSED).gte('due_date', ws).lte('due_date', addDays(ws, 6));
          case 'open': return x.not('status', 'in', CLOSED);
          default: return x;
        }
      },
      order: { column: 'position', ascending: true },
      limit: q.limit ?? 100, offset: q.offset,
    });
  }

  /** One task with its subtasks, blockers and what it blocks (each visible through RLS). */
  async getTask(token: string, b: string, id: string) {
    const task = await this.tasks(token, b).get(id, TASK_SELECT);
    const db = this.db(token);
    const [subs, out, inc] = await Promise.all([
      db.from('tasks').select('id, title, status, priority, assignee_user_id, due_date, position')
        .eq('business_id', b).eq('parent_task_id', id).order('position'),
      db.from('task_dependencies').select('depends_on_task_id, kind, task:tasks!task_dependencies_depends_on_task_id_fkey(id, title, status)')
        .eq('business_id', b).eq('task_id', id),
      db.from('task_dependencies').select('task_id, kind, task:tasks!task_dependencies_task_id_fkey(id, title, status)')
        .eq('business_id', b).eq('depends_on_task_id', id),
    ]);
    for (const r of [subs, out, inc]) if (r.error) throw dbError(r.error);
    const pick = (rows: any[] | null, kind: string) => (rows ?? []).filter((r) => r.kind === kind && r.task).map((r) => r.task);
    return {
      ...task,
      subtasks: subs.data ?? [],
      blocked_by: pick(out.data, 'blocks'),
      blocking: pick(inc.data, 'blocks'),
      related: [...pick(out.data, 'relates'), ...pick(inc.data, 'relates')],
    };
  }
  createTask(token: string, userId: string, b: string, dto: CreateTaskDto) {
    return this.tasks(token, b).insert({ assignee_user_id: userId, ...toColumns(cleanTags(dto), TASK_COLS) }, TASK_SELECT);
  }
  updateTask(token: string, b: string, id: string, dto: UpdateTaskDto) {
    return this.tasks(token, b).update(id, toColumns(cleanTags(dto), TASK_COLS), TASK_SELECT);
  }
  removeTask(token: string, b: string, id: string) { return this.tasks(token, b).remove(id); }

  /** Board drag-and-drop: target column + 0-based index; the column is renumbered in the database. */
  async moveTask(token: string, b: string, id: string, dto: MoveTaskDto) {
    await this.tasks(token, b).get(id, 'id');
    await this.rpc(token, 'work_move_task', { p_task: id, p_status: dto.status, p_index: dto.index });
    return this.tasks(token, b).get(id, TASK_SELECT);
  }

  // ── Dependencies ────────────────────────────────────────────────────────────
  async addDependency(token: string, b: string, taskId: string, dto: DependencyDto) {
    if (dto.dependsOnTaskId === taskId) throw new BadRequestException('A task cannot wait on itself.');
    const { data, error } = await this.db(token).from('task_dependencies')
      .insert({ business_id: b, task_id: taskId, depends_on_task_id: dto.dependsOnTaskId, kind: dto.kind ?? 'blocks' })
      .select('task_id, depends_on_task_id, kind, created_at').single();
    if (error) throw dbError(error);
    return data;
  }
  async removeDependency(token: string, b: string, taskId: string, dependsOnTaskId: string) {
    const { data, error } = await this.db(token).from('task_dependencies').delete()
      .eq('business_id', b).eq('task_id', taskId).eq('depends_on_task_id', dependsOnTaskId).select('task_id');
    if (error) throw dbError(error);
    if (!data?.length) throw new NotFoundException('Dependency not found.');
    return { taskId, dependsOnTaskId, deleted: true };
  }

  // ── Comments ────────────────────────────────────────────────────────────────
  private comments(t: string, b: string) { return this.repo(t, b, 'task_comments', 'Comment not found.'); }
  listComments(token: string, b: string, taskId: string, limit?: number, offset?: number) {
    return this.comments(token, b).list({
      select: 'id, task_id, parent_comment_id, author_user_id, body, mentions, edited_at, created_at',
      eq: { task_id: taskId }, order: { column: 'created_at' }, limit: limit ?? 100, offset,
    });
  }
  async addComment(token: string, userId: string, b: string, taskId: string, dto: CreateCommentDto) {
    await this.tasks(token, b).get(taskId, 'id');
    return this.comments(token, b).insert({
      task_id: taskId, author_user_id: userId, body: dto.body.trim(),
      parent_comment_id: dto.parentCommentId ?? null, mentions: [...new Set(dto.mentions ?? [])],
    });
  }
  updateComment(token: string, b: string, id: string, dto: UpdateCommentDto) {
    const patch: Record<string, unknown> = { body: dto.body.trim() };
    if (dto.mentions) patch.mentions = [...new Set(dto.mentions)];
    return this.comments(token, b).update(id, patch);
  }
  removeComment(token: string, b: string, id: string) { return this.comments(token, b).remove(id); }

  // ── Attachments (private bucket task-files; signed URLs only) ──────────────
  private attachments(t: string, b: string) { return this.repo(t, b, 'task_attachments', 'File not found.'); }
  async attachmentUploadUrl(token: string, b: string, taskId: string, dto: AttachmentUploadUrlDto) {
    await this.tasks(token, b).get(taskId, 'id');
    const path = `${b}/${taskId}/${randomUUID()}.${ATTACHMENT_TYPES[dto.contentType]}`;
    const { data, error } = await this.db(token).storage.from(BUCKET).createSignedUploadUrl(path);
    if (error || !data) throw new BadRequestException('Could not prepare the upload. Please try again.');
    return { signedUrl: data.signedUrl, token: data.token, storagePath: path };
  }
  listAttachments(token: string, b: string, taskId: string) {
    return this.attachments(token, b).list({ eq: { task_id: taskId }, order: { column: 'created_at', ascending: false }, limit: 100 });
  }
  async addAttachment(token: string, b: string, taskId: string, dto: CreateAttachmentDto) {
    const prefix = `${b}/${taskId}/`;
    if (!dto.storagePath.startsWith(prefix) || dto.storagePath.includes('..') || dto.storagePath.slice(prefix.length).includes('/')) {
      throw new BadRequestException('That file does not belong to this task.');
    }
    return this.attachments(token, b).insert({
      task_id: taskId, storage_path: dto.storagePath, file_name: dto.fileName.trim(),
      content_type: dto.contentType, size_bytes: dto.sizeBytes ?? null,
    });
  }
  async attachmentUrl(token: string, b: string, id: string) {
    const file = await this.attachments(token, b).get(id);
    const { data, error } = await this.db(token).storage.from(BUCKET).createSignedUrl(file.storage_path, 300, { download: file.file_name });
    if (error || !data) throw new NotFoundException('The file is no longer available.');
    return { signedUrl: data.signedUrl, expiresIn: 300 };
  }
  async removeAttachment(token: string, b: string, id: string) {
    const repo = this.attachments(token, b);
    const file = await repo.get(id);
    const removed = await repo.remove(id);
    await this.db(token).storage.from(BUCKET).remove([file.storage_path]);
    return removed;
  }

  // ── Feeds (one RPC each; RLS applies inside) ───────────────────────────────
  overview(token: string, b: string) { return this.rpc(token, 'work_overview', { p_business: b }); }
  calendar(token: string, b: string, q: CalendarQueryDto) {
    return this.rpc(token, 'work_calendar', { p_business: b, p_from: q.from, p_to: q.to, p_mine: q.mine ?? false });
  }
  timeline(token: string, b: string, q: TimelineQueryDto) {
    return this.rpc(token, 'work_timeline', { p_business: b, p_from: q.from, p_to: q.to, p_project: q.projectId ?? null });
  }
  workload(token: string, b: string) { return this.rpc(token, 'work_workload', { p_business: b }); }

  /** One-time, idempotent import of the old workspace JSON (projects, milestones, tasks, comments). */
  importWorkspace(token: string, b: string) { return this.rpc(token, 'work_import_workspace', { p_business: b }); }
}

import { Injectable } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { TableRepo, toColumns } from '../../common/db/table-repo';
import { dbError } from '../../common/db/db-error';
import { businessToday } from '../../common/time/business-date';
import {
  CreateProjectDto, CreateTaskDto, ListProjectsDto, ListTasksDto, UpdateProjectDto, UpdateTaskDto,
} from './work.dto';

const PROJECT_COLS = {
  name: 'name', customerId: 'customer_id', dealId: 'deal_id', status: 'status', budget: 'budget',
  startDate: 'start_date', dueDate: 'due_date',
} as const;
const TASK_COLS = {
  title: 'title', description: 'description', status: 'status', priority: 'priority', projectId: 'project_id',
  dealId: 'deal_id', customerId: 'customer_id', assigneeUserId: 'assignee_user_id', dueDate: 'due_date', position: 'position',
} as const;
const TASK_SELECT = '*, project:projects(id, name), customer:customers(id, name)';

/** Projects and tasks. Employees see their own tasks; managers see and plan everything (RLS). */
@Injectable()
export class WorkService {
  constructor(private readonly supabase: SupabaseService) {}

  private projects(t: string, b: string) { return new TableRepo(this.supabase.forUser(t), 'projects', b, 'Project not found.'); }
  private tasks(t: string, b: string) { return new TableRepo(this.supabase.forUser(t), 'tasks', b, 'Task not found.'); }

  async listProjects(token: string, b: string, q: ListProjectsDto) {
    const page = await this.projects(token, b).list({
      select: '*, customer:customers(id, name)',
      eq: { status: q.status, customer_id: q.customerId },
      search: { raw: q.search, columns: ['name'] },
      order: { column: 'updated_at', ascending: false },
      limit: q.limit, offset: q.offset,
    });
    // Progress = done tasks / all tasks, per project on this page.
    const ids = page.data.map((p: any) => p.id);
    if (ids.length) {
      const { data, error } = await this.supabase.forUser(token).from('tasks').select('project_id, status')
        .eq('business_id', b).in('project_id', ids);
      if (error) throw dbError(error);
      const agg = new Map<string, { total: number; done: number }>();
      for (const t of data ?? []) {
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
  getProject(token: string, b: string, id: string) { return this.projects(token, b).get(id, '*, customer:customers(id, name)'); }
  createProject(token: string, b: string, dto: CreateProjectDto) { return this.projects(token, b).insert(toColumns(dto, PROJECT_COLS)); }
  updateProject(token: string, b: string, id: string, dto: UpdateProjectDto) { return this.projects(token, b).update(id, toColumns(dto, PROJECT_COLS)); }
  removeProject(token: string, b: string, id: string) { return this.projects(token, b).remove(id); }

  listTasks(token: string, userId: string, b: string, q: ListTasksDto) {
    const today = businessToday();
    return this.tasks(token, b).list({
      select: TASK_SELECT,
      eq: { status: q.status, project_id: q.projectId, assignee_user_id: q.assignee === 'me' ? userId : undefined },
      search: { raw: q.search, columns: ['title', 'description'] },
      refine: (x) => q.due === 'overdue' ? x.neq('status', 'done').lt('due_date', today)
        : q.due === 'today' ? x.neq('status', 'done').eq('due_date', today)
        : q.due === 'open' ? x.neq('status', 'done')
        : x,
      order: { column: 'position', ascending: true },
      limit: q.limit ?? 100, offset: q.offset,
    });
  }
  getTask(token: string, b: string, id: string) { return this.tasks(token, b).get(id, TASK_SELECT); }
  createTask(token: string, userId: string, b: string, dto: CreateTaskDto) {
    return this.tasks(token, b).insert({ assignee_user_id: userId, ...toColumns(dto, TASK_COLS) }, TASK_SELECT);
  }
  updateTask(token: string, b: string, id: string, dto: UpdateTaskDto) {
    return this.tasks(token, b).update(id, toColumns(dto, TASK_COLS), TASK_SELECT);
  }
  removeTask(token: string, b: string, id: string) { return this.tasks(token, b).remove(id); }
}

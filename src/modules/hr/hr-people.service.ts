import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SupabaseService } from '../../supabase/supabase.service';
import { TableRepo } from '../../common/db/table-repo';
import { dbError } from '../../common/db/db-error';
import { businessToday } from '../../common/time/business-date';
import { AuditService } from '../../common/audit/audit.service';
import { EmailService } from '../../email/email.service';
import { TeamService } from '../team/team.service';
import { BusinessRole } from '../team/team.dto';
import { loginLinkEmail } from '../team/team.emails';
import {
  CreateDocDto, CreateHrEmployeeDto, CreatePayslipDto, DocUploadUrlDto, EmployeeFieldsDto, GoalDto, ListEmployeesDto, ListPayslipsDto, PayMonthDto, ReviewDto, ShiftDto, UpdateGoalDto,
} from './hr-people.dto';

const BUCKET = 'hr-documents';
const EXT: Record<string, string> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const EMP_SELECT = '*, shift:shift_templates(id, name, start_time, end_time, work_days, grace_minutes)';
const EMP_COLS: Record<string, string> = {
  fullName: 'full_name', phone: 'phone', jobTitle: 'job_title', department: 'department', employmentType: 'employment_type',
  startDate: 'start_date', accessRole: 'access_role', shiftId: 'shift_id', workMode: 'work_mode', managerUserId: 'manager_user_id',
  annualLeaveDays: 'annual_leave_days', sickLeaveDays: 'sick_leave_days',
  baseSalary: 'base_salary', payCycle: 'pay_cycle', bankAccount: 'bank_account',
};

export interface PayrollLine {
  employeeId: string; fullName: string; jobTitle: string | null; baseSalary: number | null; gross: number | null;
  deductions: number | null; net: number | null; paidAt: string | null; payslipId: string | null;
}

const hhmm = (t: string | null | undefined) => (t ? t.slice(0, 5) : null);
export const toShift = (s: any) => s && ({
  id: s.id, name: s.name, startTime: hhmm(s.start_time), endTime: hhmm(s.end_time), workDays: s.work_days ?? [], graceMinutes: s.grace_minutes ?? 0,
});
export const toEmployee = (r: any) => ({
  id: r.id, userId: r.user_id, employeeCode: r.employee_code, fullName: r.full_name, email: r.email, phone: r.phone,
  jobTitle: r.job_title, department: r.department, employmentType: r.employment_type, startDate: r.start_date,
  status: r.status, accessRole: r.access_role, shiftId: r.shift_id, workMode: r.work_mode, shift: toShift(r.shift) ?? null,
  managerUserId: r.manager_user_id, annualLeaveDays: Number(r.annual_leave_days), sickLeaveDays: Number(r.sick_leave_days),
  baseSalary: r.base_salary !== null && r.base_salary !== undefined ? Number(r.base_salary) : null,
  payCycle: r.pay_cycle ?? null, bankAccount: r.bank_account ?? null,
  hasLogin: !!r.user_id, createdAt: r.created_at, updatedAt: r.updated_at,
});
const toDoc = (d: any) => ({ id: d.id, employeeId: d.employee_id, title: d.title, category: d.category, storagePath: d.storage_path, expiresOn: d.expires_on, createdAt: d.created_at });
const toGoal = (g: any) => ({ id: g.id, employeeId: g.employee_id, title: g.title, description: g.description, dueDate: g.due_date, progress: g.progress, status: g.status, createdAt: g.created_at, updatedAt: g.updated_at });
const toReview = (r: any) => ({ id: r.id, employeeId: r.employee_id, period: r.period, rating: r.rating, strengths: r.strengths, improvements: r.improvements, reviewerId: r.reviewer_id, createdAt: r.created_at });

function toPatch(dto: EmployeeFieldsDto): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, col] of Object.entries(EMP_COLS)) {
    const v = (dto as Record<string, unknown>)[k];
    if (v === undefined) continue;
    out[col] = typeof v === 'string' ? (v.trim() === '' ? null : v.trim()) : v;
  }
  return out;
}

/** Employee records, shifts, HR documents, goals and reviews. Writes run under the caller's JWT (RLS). */
@Injectable()
export class HrPeopleService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly team: TeamService,
    private readonly email: EmailService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
  ) {}

  private repo(t: string, b: string, table: string, nf: string) { return new TableRepo(this.supabase.forUser(t), table, b, nf); }
  private employeesRepo(t: string, b: string) { return this.repo(t, b, 'employees', 'Employee not found.'); }

  // ── Employees ──────────────────────────────────────────────────────────────
  async listEmployees(t: string, b: string, q: ListEmployeesDto) {
    let x = this.supabase.forUser(t).from('employees').select(EMP_SELECT).eq('business_id', b).order('employee_code');
    if ((q.status ?? 'active') !== 'all') x = x.eq('status', q.status ?? 'active');
    const { data, error } = await x;
    if (error) throw dbError(error);
    return (data ?? []).map(toEmployee);
  }

  async me(t: string, userId: string, b: string) {
    const { data, error } = await this.supabase.forUser(t).from('employees').select(EMP_SELECT)
      .eq('business_id', b).eq('user_id', userId).maybeSingle();
    if (error) throw dbError(error);
    return data ? toEmployee(data) : null;
  }

  async getEmployee(t: string, b: string, id: string) {
    return toEmployee(await this.employeesRepo(t, b).get(id, EMP_SELECT));
  }

  /**
   * Records the employee. With `inviteToLogin` it also creates their login and e-mails the
   * sign-in details (counts against the plan's team logins); without it nothing is sent and
   * no account is made — they can be invited later from the employee's page.
   */
  async createEmployee(t: string, actorId: string, b: string, dto: CreateHrEmployeeDto) {
    const email = dto.email.trim().toLowerCase();
    const { data: dupe } = await this.supabase.forUser(t).from('employees').select('id, status')
      .eq('business_id', b).ilike('email', email).maybeSingle();
    if (dupe) throw new ConflictException(dupe.status === 'archived'
      ? 'This person is in your archived employees — restore them instead.' : 'This person is already an employee.');

    if (!dto.inviteToLogin) {
      const created = await this.employeesRepo(t, b).insert({ ...toPatch(dto), user_id: null, email, employee_code: 'pending' }, EMP_SELECT);
      this.audit.record({ businessId: b, userId: actorId, action: 'hr.employee_create', entity: 'employees', entityId: created.id, details: { login: false } });
      return { employee: toEmployee(created), account: { invited: false, credentialsSent: false, accountCreated: false, message: null } };
    }
    const account = await this.team.createEmployee(t, b, actorId, {
      email, role: dto.accessRole as BusinessRole, displayName: dto.fullName.trim(), jobTitle: dto.jobTitle?.trim() || undefined,
    });
    const row = { ...toPatch(dto), user_id: account.userId, email, employee_code: 'pending' };
    const created = await this.employeesRepo(t, b).insert(row, EMP_SELECT);
    return { employee: toEmployee(created), account: { invited: true, credentialsSent: account.credentialsSent, accountCreated: account.accountCreated, message: account.message } };
  }

  async updateEmployee(t: string, actorId: string, b: string, id: string, dto: EmployeeFieldsDto) {
    const before = await this.employeesRepo(t, b).get(id);
    const patch = toPatch(dto);
    if (patch.shift_id) await this.repo(t, b, 'shift_templates', 'Shift not found.').get(patch.shift_id as string, 'id');
    const after = await this.employeesRepo(t, b).update(id, patch, EMP_SELECT);
    if (before.user_id && before.status === 'active') {
      const m: Record<string, unknown> = {};
      if (patch.access_role && patch.access_role !== before.access_role) m.role = patch.access_role;
      if (patch.full_name) m.display_name = patch.full_name;
      if ('job_title' in patch) m.job_title = patch.job_title;
      if (Object.keys(m).length) {
        // Membership write after BusinessScopeGuard + @Roles('admin') (allow-listed in CLAUDE.md).
        const { error } = await this.supabase.admin().from('business_members').update(m)
          .eq('business_id', b).eq('user_id', before.user_id).neq('role', 'owner');
        if (error) throw dbError(error);
      }
    }
    this.audit.record({ businessId: b, userId: actorId, action: 'hr.employee_update', entity: 'employees', entityId: id, details: { fields: Object.keys(patch) } });
    return toEmployee(after);
  }

  /** Archive keeps the record and history but removes the login's access to this business. */
  async archiveEmployee(t: string, actorId: string, b: string, id: string) {
    const emp = await this.employeesRepo(t, b).get(id);
    if (emp.user_id === actorId) throw new BadRequestException('You cannot archive yourself.');
    if (emp.status === 'archived') return toEmployee(await this.employeesRepo(t, b).get(id, EMP_SELECT));
    const after = await this.employeesRepo(t, b).update(id, { status: 'archived' }, EMP_SELECT);
    if (emp.user_id) {
      const { error } = await this.supabase.admin().from('business_members').delete()
        .eq('business_id', b).eq('user_id', emp.user_id).neq('role', 'owner');
      if (error) throw dbError(error);
    }
    this.audit.record({ businessId: b, userId: actorId, action: 'hr.employee_archive', entity: 'employees', entityId: id });
    return toEmployee(after);
  }

  async restoreEmployee(t: string, actorId: string, b: string, id: string) {
    const emp = await this.employeesRepo(t, b).get(id);
    const after = await this.employeesRepo(t, b).update(id, { status: 'active' }, EMP_SELECT);
    if (emp.user_id) {
      const { error } = await this.supabase.admin().from('business_members').upsert(
        { business_id: b, user_id: emp.user_id, role: emp.access_role, display_name: emp.full_name, job_title: emp.job_title },
        { onConflict: 'business_id,user_id', ignoreDuplicates: true });
      if (error) throw dbError(error);
    }
    this.audit.record({ businessId: b, userId: actorId, action: 'hr.employee_restore', entity: 'employees', entityId: id });
    return toEmployee(after);
  }

  /**
   * Gives an employee record that has no login one (older records, or a create whose
   * account step failed) and e-mails the details. Already linked → a fresh sign-in link.
   */
  async inviteLogin(t: string, actorId: string, b: string, id: string) {
    const emp = await this.employeesRepo(t, b).get(id);
    if (emp.status !== 'active') throw new BadRequestException('Restore this employee before inviting them.');
    if (emp.user_id) return { ...(await this.sendLoginLink(t, actorId, b, id)), accountCreated: false, message: 'We e-mailed them a sign-in link.' };
    if (!emp.email) throw new BadRequestException('Add the employee\'s e-mail address first.');
    const account = await this.team.createEmployee(t, b, actorId, {
      email: emp.email, role: emp.access_role as BusinessRole, displayName: emp.full_name, jobTitle: emp.job_title || undefined,
    });
    const after = await this.employeesRepo(t, b).update(id, { user_id: account.userId }, EMP_SELECT);
    this.audit.record({ businessId: b, userId: actorId, action: 'hr.login_invite', entity: 'employees', entityId: id, details: { sent: account.credentialsSent } });
    return { sent: account.credentialsSent, email: emp.email, accountCreated: account.accountCreated, message: account.message, employee: toEmployee(after) };
  }

  /** E-mails a fresh "set your password" link (never reveals or resets a password itself). */
  async sendLoginLink(t: string, actorId: string, b: string, id: string) {
    const emp = await this.employeesRepo(t, b).get(id);
    if (!emp.user_id || emp.status !== 'active') throw new BadRequestException('This employee has no active login.');
    const base = (this.config.get<string>('APP_PUBLIC_URL') ?? 'https://raqmio.com').replace(/\/$/, '');
    const { data, error } = await this.supabase.admin().auth.admin.generateLink({
      type: 'recovery', email: emp.email, options: { redirectTo: `${base}/auth/callback` },
    });
    const link = data?.properties?.action_link;
    if (error || !link) throw new BadRequestException('We could not prepare the sign-in link. Please try again.');
    const { data: biz } = await this.supabase.forUser(t).from('businesses').select('business_name, name').eq('id', b).maybeSingle();
    const mail = loginLinkEmail({ name: emp.full_name, businessName: biz?.business_name ?? biz?.name ?? 'Raqimo', email: emp.email, link });
    const sent = await this.email.send({ to: emp.email, toName: emp.full_name, subject: mail.subject, html: mail.html });
    this.audit.record({ businessId: b, userId: actorId, action: 'hr.login_link', entity: 'employees', entityId: id, details: { sent } });
    if (!sent) throw new BadRequestException('The e-mail could not be sent. Please try again later.');
    return { sent: true, email: emp.email };
  }

  // ── Overview ───────────────────────────────────────────────────────────────
  async overview(t: string, b: string) {
    const db = this.supabase.forUser(t);
    const today = businessToday();
    const [emps, att, leave] = await Promise.all([
      db.from('employees').select('id, user_id, full_name, employee_code, job_title, department, status').eq('business_id', b).eq('status', 'active'),
      db.from('attendance').select('user_id, clock_in_at, clock_out_at, late_minutes, within_geofence').eq('business_id', b).eq('work_date', today),
      db.from('leave_requests').select('user_id, status, start_date, end_date, kind').eq('business_id', b).in('status', ['pending', 'approved']).gte('end_date', today),
    ]);
    for (const r of [emps, att, leave]) if (r.error) throw dbError(r.error);
    const employees = emps.data ?? [];
    const byUser = new Map(employees.filter((e) => e.user_id).map((e) => [e.user_id as string, e]));
    const present = (att.data ?? []).filter((a) => byUser.has(a.user_id));
    const onLeaveToday = (leave.data ?? []).filter((l) => l.status === 'approved' && l.start_date <= today && l.end_date >= today);
    const departments = new Map<string, number>();
    for (const e of employees) departments.set(e.department || 'Unassigned', (departments.get(e.department || 'Unassigned') ?? 0) + 1);
    const status = (e: any) => {
      const a = present.find((p) => p.user_id === e.user_id);
      if (a) return a.clock_out_at ? 'checked_out' : a.late_minutes > 0 ? 'late' : 'present';
      if (onLeaveToday.some((l) => l.user_id === e.user_id)) return 'on_leave';
      return 'not_in';
    };
    return {
      date: today,
      activeEmployees: employees.length,
      presentToday: present.length,
      lateToday: present.filter((a) => (a.late_minutes ?? 0) > 0).length,
      onLeaveToday: onLeaveToday.length,
      pendingLeave: (leave.data ?? []).filter((l) => l.status === 'pending').length,
      departments: [...departments.entries()].map(([name, count]) => ({ name, count })).sort((a, b2) => b2.count - a.count),
      directory: employees.map((e) => ({ id: e.id, fullName: e.full_name, employeeCode: e.employee_code, jobTitle: e.job_title, department: e.department, today: status(e) })),
    };
  }

  // ── Shifts ─────────────────────────────────────────────────────────────────
  async listShifts(t: string, b: string) {
    const { data, error } = await this.supabase.forUser(t).from('shift_templates').select('*').eq('business_id', b).order('start_time');
    if (error) throw dbError(error);
    return (data ?? []).map(toShift);
  }
  private shiftRow(d: ShiftDto) {
    return { name: d.name.trim(), start_time: d.startTime, end_time: d.endTime, work_days: [...new Set(d.workDays)].sort(), grace_minutes: d.graceMinutes ?? 10 };
  }
  async createShift(t: string, b: string, d: ShiftDto) { return toShift(await this.repo(t, b, 'shift_templates', 'Shift not found.').insert(this.shiftRow(d))); }
  async updateShift(t: string, b: string, id: string, d: ShiftDto) { return toShift(await this.repo(t, b, 'shift_templates', 'Shift not found.').update(id, this.shiftRow(d))); }
  removeShift(t: string, b: string, id: string) { return this.repo(t, b, 'shift_templates', 'Shift not found.').remove(id); }

  // ── Documents ──────────────────────────────────────────────────────────────
  async documentUploadUrl(t: string, b: string, dto: DocUploadUrlDto) {
    const emp = await this.employeesRepo(t, b).get(dto.employeeId, 'id, user_id');
    const path = `${b}/${emp.user_id ?? emp.id}/${Date.now()}.${EXT[dto.contentType]}`;
    const { data, error } = await this.supabase.forUser(t).storage.from(BUCKET).createSignedUploadUrl(path);
    if (error || !data) throw new BadRequestException('Could not prepare the upload. Please try again.');
    return { signedUrl: data.signedUrl, token: data.token, storagePath: path };
  }
  async listDocuments(t: string, b: string, employeeId: string) {
    const { data } = await this.repo(t, b, 'hr_documents', 'Document not found.').list({ eq: { employee_id: employeeId }, order: { column: 'created_at', ascending: false }, limit: 200 });
    return data.map(toDoc);
  }
  async createDocument(t: string, b: string, employeeId: string, d: CreateDocDto) {
    const emp = await this.employeesRepo(t, b).get(employeeId, 'id, user_id');
    const prefix = `${b}/${emp.user_id ?? emp.id}/`;
    if (!d.storagePath.startsWith(prefix) || d.storagePath.includes('..')) throw new BadRequestException('That file does not belong to this employee.');
    const row = await this.repo(t, b, 'hr_documents', 'Document not found.').insert({
      employee_id: employeeId, title: d.title.trim(), category: d.category, storage_path: d.storagePath, expires_on: d.expiresOn?.slice(0, 10) || null,
    });
    return toDoc(row);
  }
  async documentUrl(t: string, b: string, id: string) {
    const doc = await this.repo(t, b, 'hr_documents', 'Document not found.').get(id);
    const { data, error } = await this.supabase.forUser(t).storage.from(BUCKET).createSignedUrl(doc.storage_path, 300);
    if (error || !data) throw new NotFoundException('The file is no longer available.');
    return { signedUrl: data.signedUrl, expiresIn: 300 };
  }
  async removeDocument(t: string, b: string, id: string) {
    const repo = this.repo(t, b, 'hr_documents', 'Document not found.');
    const doc = await repo.get(id);
    await this.supabase.forUser(t).storage.from(BUCKET).remove([doc.storage_path]);
    return repo.remove(id);
  }

  // ── Goals & reviews ────────────────────────────────────────────────────────
  async listGoals(t: string, b: string, employeeId?: string) {
    const { data } = await this.repo(t, b, 'employee_goals', 'Goal not found.').list({ eq: { employee_id: employeeId }, order: { column: 'created_at', ascending: false }, limit: 500 });
    return data.map(toGoal);
  }
  async createGoal(t: string, b: string, d: GoalDto) {
    return toGoal(await this.repo(t, b, 'employee_goals', 'Goal not found.').insert({
      employee_id: d.employeeId, title: d.title.trim(), description: d.description?.trim() || null, due_date: d.dueDate?.slice(0, 10) || null,
    }));
  }
  async updateGoal(t: string, b: string, id: string, d: UpdateGoalDto) {
    const patch: Record<string, unknown> = {};
    if (d.title !== undefined) patch.title = d.title.trim();
    if (d.description !== undefined) patch.description = d.description.trim() || null;
    if (d.dueDate !== undefined) patch.due_date = d.dueDate.slice(0, 10) || null;
    if (d.status !== undefined) patch.status = d.status;
    return toGoal(await this.repo(t, b, 'employee_goals', 'Goal not found.').update(id, patch));
  }
  removeGoal(t: string, b: string, id: string) { return this.repo(t, b, 'employee_goals', 'Goal not found.').remove(id); }
  async goalProgress(t: string, id: string, progress: number) {
    const { data, error } = await this.supabase.forUser(t).rpc('hr_goal_progress', { p_goal_id: id, p_progress: progress });
    if (error) throw dbError(error);
    return toGoal(data);
  }
  async listReviews(t: string, b: string, employeeId?: string) {
    const { data } = await this.repo(t, b, 'performance_reviews', 'Review not found.').list({ eq: { employee_id: employeeId }, order: { column: 'created_at', ascending: false }, limit: 500 });
    return data.map(toReview);
  }
  async createReview(t: string, b: string, d: ReviewDto) {
    return toReview(await this.repo(t, b, 'performance_reviews', 'Review not found.').insert({
      employee_id: d.employeeId, period: d.period.trim(), rating: d.rating, strengths: d.strengths?.trim() || null, improvements: d.improvements?.trim() || null,
    }));
  }

  // ── Payroll ────────────────────────────────────────────────────────────────
  private static toPayslip = (p: any) => ({
    id: p.id, employeeId: p.employee_id, periodMonth: p.period_month,
    gross: Number(p.gross), deductions: Number(p.deductions), net: Number(p.net),
    notes: p.notes ?? null, paidAt: p.paid_at ?? null, createdAt: p.created_at,
  });

  async listPayslips(t: string, b: string, employeeId: string, q: ListPayslipsDto) {
    let x = this.supabase.forUser(t).from('payslips').select('*')
      .eq('business_id', b).eq('employee_id', employeeId).order('period_month', { ascending: false }).limit(60);
    if (q.month) x = x.eq('period_month', q.month);
    const { data, error } = await x;
    if (error) throw dbError(error);
    return (data ?? []).map(HrPeopleService.toPayslip);
  }

  async createPayslip(t: string, b: string, d: CreatePayslipDto) {
    const row = await this.repo(t, b, 'payslips', 'Payslip not found.').insert({
      employee_id: d.employeeId, period_month: d.periodMonth,
      gross: d.gross, deductions: d.deductions ?? 0,
      notes: d.notes?.trim() || null, paid_at: d.paidAt?.slice(0, 10) || null,
      created_by: (await this.supabase.forUser(t).auth.getUser()).data.user?.id,
    });
    return HrPeopleService.toPayslip(row);
  }

  /**
   * Record salaries as paid. No money moves: it is the owner's note that it did.
   * The database adds the month's one "Salaries" expense from these payslips.
   */
  async payMonth(t: string, userId: string, b: string, d: PayMonthDto) {
    const paidAt = d.paidAt.slice(0, 10);
    if (paidAt > businessToday()) throw new BadRequestException('The payment date cannot be in the future.');
    const team = await this.payrollSummary(t, b, d.month);
    const chosen = new Map((d.lines ?? []).map((l) => [l.employeeId, l]));
    const due = team.filter((e) => !e.paidAt && (d.lines ? chosen.has(e.employeeId) : (e.gross ?? e.baseSalary ?? 0) > 0));
    if (!due.length) throw new BadRequestException(team.some((e) => e.paidAt) ? 'Everyone is already paid for this month.' : 'Add salaries to your employees first.');
    const rows = due.map((e) => {
      const l = chosen.get(e.employeeId);
      return {
        business_id: b, employee_id: e.employeeId, period_month: d.month, paid_at: paidAt, created_by: userId,
        gross: l?.gross ?? e.gross ?? e.baseSalary ?? 0, deductions: l?.deductions ?? e.deductions ?? 0,
      };
    });
    const { data, error } = await this.supabase.forUser(t).from('payslips')
      .upsert(rows, { onConflict: 'business_id,employee_id,period_month' }).select('id, net');
    if (error) throw dbError(error);
    const total = Math.round((data ?? []).reduce((s, r: any) => s + Number(r.net), 0) * 100) / 100;
    this.audit.record({ businessId: b, userId, action: 'payroll.pay', entity: 'payslips', entityId: b, details: { month: d.month, people: rows.length, total } });
    return { month: d.month, people: rows.length, total };
  }

  async undoMonth(t: string, userId: string, b: string, month: string) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new BadRequestException('Unknown month.');
    const { data, error } = await this.supabase.forUser(t).from('payslips').delete().eq('business_id', b).eq('period_month', month).select('id');
    if (error) throw dbError(error);
    this.audit.record({ businessId: b, userId, action: 'payroll.undo', entity: 'payslips', entityId: b, details: { month, people: data?.length ?? 0 } });
    return { month, removed: data?.length ?? 0 };
  }

  async payrollSummary(t: string, b: string, month?: string): Promise<PayrollLine[]> {
    const { data, error } = await this.supabase.forUser(t).rpc('payroll_summary', {
      p_business_id: b, ...(month ? { p_month: month } : {}),
    });
    if (error) throw dbError(error);
    return (data ?? []).map((r: any) => ({
      employeeId: r.employee_id, fullName: r.full_name, jobTitle: r.job_title,
      baseSalary: r.base_salary !== null ? Number(r.base_salary) : null,
      gross: r.gross !== null ? Number(r.gross) : null,
      deductions: r.deductions !== null ? Number(r.deductions) : null,
      net: r.net !== null ? Number(r.net) : null,
      paidAt: r.paid_at ?? null, payslipId: r.payslip_id ?? null,
    }));
  }
}

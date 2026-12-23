import { BadRequestException, Injectable } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { TableRepo } from '../../common/db/table-repo';
import { dbError } from '../../common/db/db-error';
import { businessToday } from '../../common/time/business-date';
import { ClockDto, CreateLeaveDto, DecideLeaveDto, ListAttendanceDto, ListLeaveDto, StartBreakDto } from './hr.dto';
import { Break, dayMinutes, OPEN_SHIFT_HOURS, WorkMode } from './attendance-day';

/** Attendance (clock in/out, geofence stamped by the DB) and leave requests. */
@Injectable()
export class HrService {
  constructor(private readonly supabase: SupabaseService) {}

  private attendance(t: string, b: string) { return new TableRepo(this.supabase.forUser(t), 'attendance', b, 'Attendance record not found.'); }
  private leave(t: string, b: string) { return new TableRepo(this.supabase.forUser(t), 'leave_requests', b, 'Leave request not found.'); }

  /**
   * The caller's day: their open shift (also one that passed midnight), else today's row.
   * `workedMinutes` is net of breaks. `geofence` is null for remote staff, so no app asks
   * them for a location.
   */
  async today(token: string, userId: string, b: string) {
    const db = this.supabase.forUser(token);
    const since = new Date(Date.now() - OPEN_SHIFT_HOURS * 3_600_000).toISOString();
    const mine = () => db.from('attendance').select('*').eq('business_id', b).eq('user_id', userId);
    const [open, day, emp, biz] = await Promise.all([
      mine().is('clock_out_at', null).gt('clock_in_at', since).order('clock_in_at', { ascending: false }).limit(1).maybeSingle(),
      mine().eq('work_date', businessToday()).maybeSingle(),
      db.from('employees').select('work_mode').eq('business_id', b).eq('user_id', userId).maybeSingle(),
      db.from('businesses').select('geofence_lat, geofence_lng, geofence_radius_m').eq('id', b).maybeSingle(),
    ]);
    for (const r of [open, day, emp, biz]) if (r.error) throw dbError(r.error);
    const record = open.data ?? day.data ?? null;
    const breaks = record ? (await this.breaksOf(token, [record.id])).get(record.id) ?? [] : [];
    const workMode = (emp.data?.work_mode ?? 'hybrid') as WorkMode; // no employee record: the owner
    const g = workMode === 'remote' ? null : biz.data;
    return {
      state: !record ? 'not_started' : record.clock_out_at ? 'done' : 'on_shift',
      record,
      workMode,
      breaks,
      currentBreak: breaks.find((x) => !x.endedAt) ?? null,
      ...dayMinutes(record, breaks),
      geofence: g?.geofence_lat != null ? { lat: g.geofence_lat, lng: g.geofence_lng, radiusM: g.geofence_radius_m } : null,
    };
  }

  /** The four things people do. The database checks the mode, the place and the clock. */
  private async act(token: string, fn: string, args: Record<string, unknown>) {
    const { data, error } = await this.supabase.forUser(token).rpc(fn, args);
    if (error) throw dbError(error);
    return data;
  }
  clockIn(token: string, _userId: string, b: string, dto: ClockDto) {
    return this.act(token, 'attendance_clock_in', { p_business_id: b, p_mode: dto.mode ?? null, p_lat: dto.lat ?? null, p_lng: dto.lng ?? null });
  }
  clockOut(token: string, _userId: string, b: string) { return this.act(token, 'attendance_clock_out', { p_business_id: b }); }
  async startBreak(token: string, userId: string, b: string, dto: StartBreakDto) {
    await this.act(token, 'attendance_break_start', { p_business_id: b, p_kind: dto.kind });
    return this.today(token, userId, b);
  }
  async endBreak(token: string, userId: string, b: string) {
    await this.act(token, 'attendance_break_end', { p_business_id: b });
    return this.today(token, userId, b);
  }

  private async breaksOf(token: string, attendanceIds: string[]) {
    const map = new Map<string, Break[]>();
    if (!attendanceIds.length) return map;
    const { data, error } = await this.supabase.forUser(token).from('attendance_breaks')
      .select('attendance_id, kind, started_at, ended_at').in('attendance_id', attendanceIds).order('started_at');
    if (error) throw dbError(error);
    for (const r of data ?? []) map.set(r.attendance_id, [...(map.get(r.attendance_id) ?? []), { kind: r.kind, startedAt: r.started_at, endedAt: r.ended_at }]);
    return map;
  }

  /** Names for rows that carry a user_id (managers see all; others only themselves — RLS). */
  private async withEmployee<T extends { user_id: string }>(token: string, b: string, res: { data: T[]; pagination: unknown }) {
    const ids = [...new Set(res.data.map((r) => r.user_id))];
    if (!ids.length) return res;
    const { data } = await this.supabase.forUser(token).from('employees')
      .select('id, user_id, full_name, employee_code, department').eq('business_id', b).in('user_id', ids);
    const m = new Map((data ?? []).map((e) => [e.user_id, { id: e.id, fullName: e.full_name, employeeCode: e.employee_code, department: e.department }]));
    return { ...res, data: res.data.map((r) => ({ ...r, employee: m.get(r.user_id) ?? null })) };
  }

  /** Managers see the team; everyone else sees their own rows (RLS). */
  async list(token: string, b: string, q: ListAttendanceDto) {
    const res = await this.withEmployee(token, b, await this.attendance(token, b).list({
      eq: { user_id: q.userId },
      refine: (x) => {
        if (q.from) x = x.gte('work_date', q.from.slice(0, 10));
        if (q.to) x = x.lte('work_date', q.to.slice(0, 10));
        return x;
      },
      order: { column: 'work_date', ascending: false },
      limit: q.limit ?? 100, offset: q.offset,
    }));
    const breaks = await this.breaksOf(token, res.data.map((r: any) => r.id));
    return { ...res, data: res.data.map((r: any) => ({ ...r, breaks: breaks.get(r.id) ?? [], ...dayMinutes(r, breaks.get(r.id) ?? []) })) };
  }

  async listLeave(token: string, userId: string, b: string, q: ListLeaveDto) {
    return this.withEmployee(token, b, await this.leave(token, b).list({
      eq: { status: q.status, user_id: q.who === 'me' ? userId : undefined },
      order: { column: 'created_at', ascending: false },
      limit: q.limit, offset: q.offset,
    }));
  }

  async requestLeave(token: string, userId: string, b: string, dto: CreateLeaveDto) {
    if (dto.endDate.slice(0, 10) < dto.startDate.slice(0, 10)) throw new BadRequestException('The leave ends before it starts.');
    const forOther = !!dto.userId && dto.userId !== userId;
    const repo = this.leave(token, b);
    // RLS decides who may record leave for someone else (owner/admin only).
    const row = await repo.insert({
      user_id: forOther ? dto.userId : userId, kind: dto.kind, start_date: dto.startDate.slice(0, 10), end_date: dto.endDate.slice(0, 10),
      reason: dto.reason?.trim() || null, status: 'pending',
    });
    if (!forOther) return row;
    // Recorded by a manager: approve straight away (deducts the balance), or undo.
    try {
      return await repo.update(row.id, { status: 'approved' });
    } catch (e) {
      await repo.remove(row.id).catch(() => undefined);
      throw e;
    }
  }

  decideLeave(token: string, b: string, id: string, dto: DecideLeaveDto) {
    return this.leave(token, b).update(id, { status: dto.decision });
  }

  cancelLeave(token: string, b: string, id: string) {
    return this.leave(token, b).update(id, { status: 'cancelled' });
  }

  /** Today's last known check-in position of each team member (owner/admin map). */
  async teamLocations(token: string, businessId: string) {
    const db = this.supabase.forUser(token);
    const { data: rows, error } = await db.from('attendance')
      .select('user_id, clock_in_at, clock_out_at, lat, lng, within_geofence')
      .eq('business_id', businessId).eq('work_date', businessToday()).not('lat', 'is', null);
    if (error) throw dbError(error);
    const ids = (rows ?? []).map((r) => r.user_id);
    const names = new Map<string, { name: string | null; role: string }>();
    if (ids.length) {
      const { data: members, error: mErr } = await db.from('business_members')
        .select('user_id, display_name, role').eq('business_id', businessId).in('user_id', ids);
      if (mErr) throw dbError(mErr);
      for (const m of members ?? []) names.set(m.user_id, { name: m.display_name, role: m.role });
    }
    return (rows ?? []).map((r) => ({
      userId: r.user_id,
      name: names.get(r.user_id)?.name ?? null,
      role: names.get(r.user_id)?.role ?? null,
      lat: r.lat, lng: r.lng,
      withinGeofence: r.within_geofence,
      clockInAt: r.clock_in_at,
      clockOutAt: r.clock_out_at,
    }));
  }
}

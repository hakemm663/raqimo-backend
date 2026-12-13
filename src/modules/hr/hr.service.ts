import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { TableRepo } from '../../common/db/table-repo';
import { dbError } from '../../common/db/db-error';
import { businessToday } from '../../common/time/business-date';
import { ClockDto, CreateLeaveDto, DecideLeaveDto, ListAttendanceDto, ListLeaveDto, HrDocUploadDto, HrDocViewDto } from './hr.dto';

const HR_BUCKET = 'hr-documents';
const HR_EXT: Record<string, string> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** Attendance (clock in/out, geofence stamped by the DB) and leave requests. */
@Injectable()
export class HrService {
  constructor(private readonly supabase: SupabaseService) {}

  private attendance(t: string, b: string) { return new TableRepo(this.supabase.forUser(t), 'attendance', b, 'Attendance record not found.'); }
  private leave(t: string, b: string) { return new TableRepo(this.supabase.forUser(t), 'leave_requests', b, 'Leave request not found.'); }

  /** Today's state for the caller: not started / on shift / done. */
  async today(token: string, userId: string, b: string) {
    const { data, error } = await this.supabase.forUser(token).from('attendance').select('*')
      .eq('business_id', b).eq('user_id', userId).eq('work_date', businessToday()).maybeSingle();
    if (error) throw dbError(error);
    const { data: biz } = await this.supabase.forUser(token).from('businesses')
      .select('geofence_lat, geofence_lng, geofence_radius_m').eq('id', b).maybeSingle();
    const state = !data ? 'not_started' : data.clock_out_at ? 'done' : 'on_shift';
    const minutes = data ? Math.round(((data.clock_out_at ? Date.parse(data.clock_out_at) : Date.now()) - Date.parse(data.clock_in_at)) / 60000) : 0;
    return { state, record: data ?? null, workedMinutes: minutes, geofence: biz?.geofence_lat != null ? { lat: biz.geofence_lat, lng: biz.geofence_lng, radiusM: biz.geofence_radius_m } : null };
  }

  async clockIn(token: string, userId: string, b: string, dto: ClockDto) {
    const { data, error } = await this.supabase.forUser(token).from('attendance')
      .insert({ business_id: b, user_id: userId, lat: dto.lat ?? null, lng: dto.lng ?? null }).select('*').single();
    if (error) {
      if (error.code === '23505') throw new ConflictException('You already clocked in today.');
      throw dbError(error);
    }
    return data;
  }

  async clockOut(token: string, userId: string, b: string) {
    const { data: open, error } = await this.supabase.forUser(token).from('attendance').select('id, clock_out_at')
      .eq('business_id', b).eq('user_id', userId).eq('work_date', businessToday()).maybeSingle();
    if (error) throw dbError(error);
    if (!open) throw new BadRequestException('You have not clocked in today.');
    if (open.clock_out_at) throw new ConflictException('You already clocked out today.');
    return this.attendance(token, b).update(open.id, { clock_out_at: new Date().toISOString() });
  }

  /** Managers see the team; everyone else sees their own rows (RLS). */
  list(token: string, b: string, q: ListAttendanceDto) {
    return this.attendance(token, b).list({
      eq: { user_id: q.userId },
      refine: (x) => {
        if (q.from) x = x.gte('work_date', q.from.slice(0, 10));
        if (q.to) x = x.lte('work_date', q.to.slice(0, 10));
        return x;
      },
      order: { column: 'work_date', ascending: false },
      limit: q.limit ?? 100, offset: q.offset,
    });
  }

  listLeave(token: string, userId: string, b: string, q: ListLeaveDto) {
    return this.leave(token, b).list({
      eq: { status: q.status, user_id: q.who === 'me' ? userId : undefined },
      order: { column: 'created_at', ascending: false },
      limit: q.limit, offset: q.offset,
    });
  }

  requestLeave(token: string, userId: string, b: string, dto: CreateLeaveDto) {
    if (dto.endDate.slice(0, 10) < dto.startDate.slice(0, 10)) throw new BadRequestException('The leave ends before it starts.');
    return this.leave(token, b).insert({
      user_id: userId, kind: dto.kind, start_date: dto.startDate.slice(0, 10), end_date: dto.endDate.slice(0, 10),
      reason: dto.reason?.trim() || null, status: 'pending',
    });
  }

  decideLeave(token: string, b: string, id: string, dto: DecideLeaveDto) {
    return this.leave(token, b).update(id, { status: dto.decision });
  }

  cancelLeave(token: string, b: string, id: string) {
    return this.leave(token, b).update(id, { status: 'cancelled' });
  }

  /** Signed upload URL for an employee document (contract, ID…). Owner/admin only (storage RLS). */
  async documentUploadUrl(token: string, businessId: string, dto: HrDocUploadDto) {
    const storagePath = `${businessId}/${dto.employeeRef}/${Date.now()}.${HR_EXT[dto.contentType]}`;
    const { data, error } = await this.supabase.forUser(token).storage.from(HR_BUCKET).createSignedUploadUrl(storagePath);
    if (error || !data) throw dbError(error ?? { message: 'upload_url_failed' });
    return { signedUrl: data.signedUrl, token: data.token, storagePath };
  }

  /** 5-minute signed URL to open a stored employee document. */
  async documentViewUrl(token: string, businessId: string, dto: HrDocViewDto) {
    if (!dto.storagePath.startsWith(`${businessId}/`) || dto.storagePath.includes('..')) {
      throw new BadRequestException({ code: 'invalid_path', message: 'Document does not belong to this business' });
    }
    const { data, error } = await this.supabase.forUser(token).storage.from(HR_BUCKET).createSignedUrl(dto.storagePath, 300);
    if (error || !data) throw dbError(error ?? { message: 'not_found' });
    return { signedUrl: data.signedUrl, expiresIn: 300 };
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

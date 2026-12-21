import { BadRequestException, Injectable } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { AuthUser } from '../../common/decorators/current-user.decorator';
import { UpdateProfileDto } from './me.dto';
import { dbError } from '../../common/db/db-error';
import { LifecycleService } from '../lifecycle/lifecycle.service';

/**
 * The signed-in user's own profile — backed by the `profiles` table, which is
 * protected by the profiles_self RLS policy (id = auth.uid()). All access uses
 * forUser(token), so a user can only ever read or write their own row.
 */
@Injectable()
export class MeService {
  constructor(private readonly supabase: SupabaseService, private readonly lifecycle: LifecycleService) {}

  /** Bootstrap call after login: profile + the businesses the user belongs to. */
  async get(user: AuthUser) {
    const db = this.supabase.forUser(user.accessToken);
    const [profileRes, membersRes] = await Promise.all([
      db.from('profiles').select('id, full_name, phone, locale, created_at, updated_at').eq('id', user.id).maybeSingle(),
      db.from('business_members').select('role, business:businesses ( id, name, name_ar, created_at )').eq('user_id', user.id),
    ]);
    if (membersRes.error) throw dbError(membersRes.error);

    // New owners: send the welcome / trial-started email (sign-up made the business by trigger,
    // so nothing else sends it). Capped so a slow mail provider never slows the app's start.
    const fresh = (membersRes.data ?? []).filter((m: any) => m.role === 'owner' && m.business?.id
      && Date.now() - Date.parse(m.business.created_at ?? '') < 3 * 86_400_000);
    if (fresh.length) {
      await Promise.race([
        Promise.all(fresh.map((m: any) => this.lifecycle.ensureWelcome(m.business.id))),
        new Promise((r) => setTimeout(r, 5000)),
      ]);
    }

    const businesses = (membersRes.data ?? []).map((m: any) => ({
      id: m.business?.id ?? null,
      name: m.business?.name ?? null,
      name_ar: m.business?.name_ar ?? null,
      role: m.role,
    }));

    return {
      id: user.id,
      email: user.email ?? null,
      full_name: profileRes.data?.full_name ?? null,
      phone: profileRes.data?.phone ?? null,
      locale: profileRes.data?.locale ?? 'ar',
      businesses,
    };
  }

  /** Update the caller's own profile. Upserts so a missing row is created defensively. */
  async update(user: AuthUser, dto: UpdateProfileDto) {
    const db = this.supabase.forUser(user.accessToken);
    const row: Record<string, unknown> = {};
    if (dto.fullName !== undefined) row.full_name = dto.fullName;
    if (dto.phone !== undefined) row.phone = dto.phone;
    if (dto.locale !== undefined) row.locale = dto.locale;

    const { data, error } = await db
      .from('profiles')
      .upsert({ id: user.id, ...row }, { onConflict: 'id' })
      .select('id, full_name, phone, locale, updated_at')
      .single();
    if (error) throw dbError(error);
    return data;
  }

  /**
   * Permanently delete the caller's account: their owned businesses (and all
   * their data) and the auth user itself. Runs the SECURITY DEFINER
   * delete_own_account() function under the caller's JWT — no service-role here.
   * Irreversible.
   */
  async deleteAccount(user: AuthUser) {
    const db = this.supabase.forUser(user.accessToken);
    const { error } = await db.rpc('delete_own_account');
    if (error) throw dbError(error);
    return { deleted: true };
  }
}

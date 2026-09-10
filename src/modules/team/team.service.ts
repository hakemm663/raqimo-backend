import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { ChangeRoleDto, InviteMemberDto } from './team.dto';

@Injectable()
export class TeamService {
  constructor(private readonly supabase: SupabaseService) {}

  /**
   * List every member of a business, joined with their profile info
   * (full name, avatar) for display in the UI.
   */
  async list(token: string, businessId: string) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db
      .from('business_members')
      .select('user_id, role, created_at, profile:profiles(id, full_name, avatar_url, email:id)')
      .eq('business_id', businessId)
      .order('created_at');

    if (error) throw new BadRequestException(error.message);

    // Enrich with email from auth.users via admin client (profiles don't store email directly)
    const admin = this.supabase.admin();
    const userIds: string[] = (data ?? []).map((m: any) => m.user_id);
    const emailMap: Record<string, string> = {};

    if (userIds.length) {
      // Fetch emails in a single query from auth.users using service role
      for (const uid of userIds) {
        const { data: u } = await admin.auth.admin.getUserById(uid);
        if (u?.user?.email) emailMap[uid] = u.user.email;
      }
    }

    return (data ?? []).map((m: any) => ({
      userId: m.user_id,
      role: m.role,
      joinedAt: m.created_at,
      fullName: m.profile?.full_name ?? null,
      avatarUrl: m.profile?.avatar_url ?? null,
      email: emailMap[m.user_id] ?? null,
    }));
  }

  /**
   * Invite a user by email. If they already have a Supabase account, add them
   * immediately. If not, they need to sign up first — we return a pending state
   * the caller can surface to the owner.
   *
   * Owners cannot be changed this way — the owner is always the business creator.
   */
  async invite(token: string, businessId: string, actorId: string, dto: InviteMemberDto) {
    const admin = this.supabase.admin();

    // Resolve email → user id
    const { data: { users }, error: listErr } = await admin.auth.admin.listUsers({ perPage: 1 });
    void listErr;

    // There's no direct "find by email" in admin SDK; use a custom query via DB
    const { data: profileRow } = await admin
      .from('profiles')
      .select('id')
      .eq('id', admin.auth.admin.getUserById as any) // fallback below
      .limit(1)
      .maybeSingle();
    void profileRow;

    // Best approach: look up auth.users via admin
    let targetUserId: string | null = null;
    {
      // List users is paged; for a targeted invite we use the listUsers filter
      // This is a known pattern — Supabase admin.auth.admin.listUsers doesn't
      // support email filter, so we use a raw admin RPC instead.
      const { data: found } = await admin.rpc('find_user_id_by_email' as any, { p_email: dto.email }).maybeSingle();
      // If function doesn't exist, fall back to listing (acceptable for small user counts)
      if (found) {
        targetUserId = (found as any).id ?? null;
      }
    }

    if (!targetUserId) {
      // Try listing recent users and matching manually as last resort
      const { data: { users: userList } } = await admin.auth.admin.listUsers({ perPage: 50 });
      const match = (userList ?? []).find((u: any) => u.email === dto.email);
      targetUserId = match?.id ?? null;
    }

    if (!targetUserId) {
      return {
        invited: false,
        pending: true,
        email: dto.email,
        message: 'That email address has no Raqimo account yet. Ask them to sign up first.',
      };
    }

    // Cannot invite yourself
    if (targetUserId === actorId) {
      throw new BadRequestException('You are already a member of this business.');
    }

    // Check they are not already a member
    const db = this.supabase.forUser(token);
    const { data: existing } = await db
      .from('business_members')
      .select('role')
      .eq('business_id', businessId)
      .eq('user_id', targetUserId)
      .maybeSingle();

    if (existing) {
      throw new ConflictException(
        `That user is already a ${existing.role} of this business. Use the change-role endpoint to update their role.`,
      );
    }

    // Add via admin client (RLS would block the inviter from inserting for someone else)
    const { data, error } = await admin
      .from('business_members')
      .insert({ business_id: businessId, user_id: targetUserId, role: dto.role })
      .select('user_id, role, created_at')
      .single();

    if (error) throw new BadRequestException(error.message);

    return { invited: true, userId: data.user_id, role: data.role, email: dto.email };
  }

  /**
   * Change a member's role. Owners are immutable.
   */
  async changeRole(token: string, businessId: string, actorId: string, targetUserId: string, dto: ChangeRoleDto) {
    const db = this.supabase.forUser(token);
    const { data: target } = await db
      .from('business_members')
      .select('role')
      .eq('business_id', businessId)
      .eq('user_id', targetUserId)
      .maybeSingle();

    if (!target) throw new NotFoundException('That user is not a member of this business.');
    if (target.role === 'owner') throw new ForbiddenException('The owner role cannot be changed.');
    if (targetUserId === actorId) throw new ForbiddenException('You cannot change your own role.');

    const admin = this.supabase.admin();
    const { data, error } = await admin
      .from('business_members')
      .update({ role: dto.role })
      .eq('business_id', businessId)
      .eq('user_id', targetUserId)
      .select('user_id, role')
      .single();

    if (error) throw new BadRequestException(error.message);
    return data;
  }

  /**
   * Remove a member from a business. Owners cannot be removed.
   */
  async removeMember(token: string, businessId: string, actorId: string, targetUserId: string) {
    const db = this.supabase.forUser(token);
    const { data: target } = await db
      .from('business_members')
      .select('role')
      .eq('business_id', businessId)
      .eq('user_id', targetUserId)
      .maybeSingle();

    if (!target) throw new NotFoundException('That user is not a member of this business.');
    if (target.role === 'owner') throw new ForbiddenException('The business owner cannot be removed.');
    if (targetUserId === actorId) throw new ForbiddenException('You cannot remove yourself. Ask another admin.');

    const admin = this.supabase.admin();
    const { error } = await admin
      .from('business_members')
      .delete()
      .eq('business_id', businessId)
      .eq('user_id', targetUserId);

    if (error) throw new BadRequestException(error.message);
    return { userId: targetUserId, removed: true };
  }
}

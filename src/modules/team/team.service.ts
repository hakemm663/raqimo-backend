import { randomInt } from 'node:crypto';
import { EmailService } from '../../email/email.service';
import { employeeWelcome, tempPassword } from './team.emails';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { AuditService } from '../../common/audit/audit.service';
import { dbError } from '../../common/db/db-error';
import { ConfigService } from '@nestjs/config';
import { ChangeRoleDto, CreateEmployeeDto, InviteMemberDto } from './team.dto';
import { entitlementFor } from '../billing/plan-entitlements';

/**
 * Team members of a business (owner / admin / accountant / viewer, and the
 * employee roles sales / courier / staff).
 *
 * Reads go through the caller's JWT (RLS: members can see their team). Adding,
 * re-roling or removing someone touches ANOTHER user's membership row, which
 * RLS deliberately does not allow a client to do directly, so those writes use
 * the service role — but only after the BusinessScopeGuard + @Roles('owner',
 * 'admin') have proven the caller administers this business, and only ever
 * scoped to that business id.
 */
/**
 * Reserved test domain (RFC 2606 / RFC 6761 `.test` never resolves): accounts on it are QA
 * employees. Their welcome e-mail is never sent — it could not be delivered, and a temp
 * password must not travel anywhere. QA signs them in with an admin-minted session instead.
 */
export const TEST_EMAIL_DOMAIN = 'raqimo.test';
export function isTestEmail(email: string): boolean {
  return email.trim().toLowerCase().endsWith(`@${TEST_EMAIL_DOMAIN}`);
}

@Injectable()
export class TeamService {
  private readonly log = new Logger('Team');
  constructor(
    private readonly supabase: SupabaseService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    private readonly email: EmailService,
  ) {}

  async list(token: string, businessId: string) {
    const db = this.supabase.forUser(token);
    const { data: members, error } = await db
      .from('business_members')
      .select('user_id, role, created_at, display_name, job_title')
      .eq('business_id', businessId)
      .order('created_at');
    if (error) throw dbError(error);

    const ids = (members ?? []).map((m: any) => m.user_id as string);
    if (!ids.length) return [];

    // Names come from profiles; e-mail addresses live only in auth.users.
    const admin = this.supabase.admin();
    const { data: profiles } = await admin.from('profiles').select('id, full_name').in('id', ids);
    const names = new Map((profiles ?? []).map((p: any) => [p.id, p.full_name as string | null]));
    const emails = new Map<string, string | null>();
    await Promise.all(ids.map(async (uid) => {
      const { data } = await admin.auth.admin.getUserById(uid);
      emails.set(uid, data?.user?.email ?? null);
    }));

    return (members ?? []).map((m: any) => ({
      userId: m.user_id,
      role: m.role,
      joinedAt: m.created_at,
      fullName: m.display_name || names.get(m.user_id) || null,
      jobTitle: m.job_title ?? null,
      email: emails.get(m.user_id) ?? null,
    }));
  }

  /**
   * Add an existing Raqimo user to the business by e-mail. If no account
   * exists yet, nothing is created and the caller is told to ask them to sign
   * up first (no e-mail enumeration beyond what an admin inviting a colleague
   * legitimately needs).
   */
  /**
   * Team logins are limited by plan (plan-entitlements.ts; the owner is not counted).
   * Staff recorded in HR without a login never count. Existing members are never removed.
   */
  async assertSeatAvailable(token: string, businessId: string) {
    const db = this.supabase.forUser(token);
    const [{ data: plan, error: planErr }, { count, error: countErr }] = await Promise.all([
      db.rpc('effective_plan', { p_business_id: businessId }),
      db.from('business_members').select('user_id', { count: 'exact', head: true }).eq('business_id', businessId).neq('role', 'owner'),
    ]);
    if (planErr) throw dbError(planErr);
    if (countErr) throw dbError(countErr);
    const { teamMembersLimit } = entitlementFor(plan as string);
    if (teamMembersLimit !== null && (count ?? 0) >= teamMembersLimit) {
      throw new ForbiddenException({
        error: 'team_limit',
        message: `Your plan includes ${teamMembersLimit} team login${teamMembersLimit === 1 ? '' : 's'}. ` +
          'Upgrade to add more — or add the person in HR without a login.',
      });
    }
  }

  async invite(token: string, businessId: string, actorId: string, dto: InviteMemberDto) {
    const admin = this.supabase.admin();
    const { data: targetUserId, error: findErr } = await admin.rpc('find_user_id_by_email', { p_email: dto.email });
    if (findErr) throw dbError(findErr);

    if (!targetUserId) {
      return {
        invited: false,
        pending: true,
        email: dto.email,
        message: 'That email address has no Raqimo account yet. Ask them to sign up first, then invite them again.',
      };
    }
    if (targetUserId === actorId) throw new BadRequestException('You are already a member of this business.');

    const { data: existing } = await this.supabase.forUser(token)
      .from('business_members').select('role')
      .eq('business_id', businessId).eq('user_id', targetUserId).maybeSingle();
    if (existing) {
      throw new ConflictException(`That person is already a ${existing.role} of this business.`);
    }
    await this.assertSeatAvailable(token, businessId);

    const { data, error } = await admin
      .from('business_members')
      .insert({ business_id: businessId, user_id: targetUserId, role: dto.role, display_name: dto.displayName ?? null, job_title: dto.jobTitle ?? null })
      .select('user_id, role, created_at')
      .single();
    if (error) throw dbError(error);

    this.audit.record({ businessId, userId: actorId, action: 'team.invite', entity: 'business_members', entityId: data.user_id, details: { role: data.role } });
    return { invited: true, userId: data.user_id, role: data.role, email: dto.email };
  }

  /**
   * The owner/admin creates an employee's account. An existing Raqimo user is
   * simply added; a new e-mail gets a Supabase Auth invitation (Supabase sends
   * the e-mail — no password ever passes through Raqimo). The employee opens
   * the link, sets their own password, and lands in the workspace with the
   * role-shaped UI.
   */
  async createEmployee(token: string, businessId: string, actorId: string, dto: CreateEmployeeDto) {
    const admin = this.supabase.admin();
    const email = dto.email.trim().toLowerCase();
    const { data: existingId, error: findErr } = await admin.rpc('find_user_id_by_email', { p_email: email });
    if (findErr) throw dbError(findErr);

    let userId = existingId as string | null;
    if (userId === actorId) throw new BadRequestException('You are already a member of this business.');
    if (userId) {
      const { data: existing } = await this.supabase.forUser(token)
        .from('business_members').select('role, display_name, job_title')
        .eq('business_id', businessId).eq('user_id', userId).maybeSingle();
      // Idempotent: already on the team → return it, no second e-mail.
      if (existing) {
        return { userId, role: existing.role, email, fullName: existing.display_name, jobTitle: existing.job_title,
          accountCreated: false, credentialsSent: false, alreadyMember: true,
          message: `That person is already a ${existing.role} of this business.` };
      }
    }

    await this.assertSeatAvailable(token, businessId);

    let password: string | null = null;
    if (!userId) {
      password = tempPassword(randomInt);
      const { data, error } = await admin.auth.admin.createUser({
        email, password, email_confirm: true,
        // invited_by / invited_business_id: the web and POST /businesses treat this account as a team member (C5).
        user_metadata: { full_name: dto.displayName, must_change_password: true, invited_by: actorId, invited_business_id: businessId },
      });
      if (error || !data?.user) throw new BadRequestException('We could not create the account. Check the e-mail address and try again.');
      userId = data.user.id;
    }

    const { data, error } = await admin
      .from('business_members')
      .insert({ business_id: businessId, user_id: userId, role: dto.role, display_name: dto.displayName, job_title: dto.jobTitle ?? null })
      .select('user_id, role, created_at, display_name, job_title')
      .single();
    if (error) throw dbError(error);

    const [{ data: biz }, { data: owner }] = await Promise.all([
      admin.from('businesses').select('business_name, name').eq('id', businessId).maybeSingle(),
      admin.from('business_members').select('display_name').eq('business_id', businessId).eq('user_id', actorId).maybeSingle(),
    ]);
    const businessName = biz?.business_name ?? biz?.name ?? 'Raqimo';
    const base = (this.config.get<string>('APP_PUBLIC_URL') ?? 'https://raqmio.com').replace(/\/$/, '');
    const mail = employeeWelcome({
      name: dto.displayName, businessName, ownerName: owner?.display_name ?? businessName, role: data.role,
      jobTitle: data.job_title, email, password, loginUrl: `${base}/auth`,
    });
    const testAccount = isTestEmail(email);
    let credentialsSent = false;
    if (testAccount) {
      // Never e-mailed, and the temp password is dropped here (it is never logged or returned).
      this.log.log(`test employee ${data.user_id.slice(0, 8)} (@${TEST_EMAIL_DOMAIN}, role ${data.role}) created — welcome e-mail skipped`);
    } else {
      credentialsSent = await this.email.send({ to: email, toName: dto.displayName, subject: mail.subject, html: mail.html });
    }

    this.audit.record({ businessId, userId: actorId, action: 'team.employee_create', entity: 'business_members', entityId: data.user_id,
      details: { role: data.role, accountCreated: !!password, credentialsSent, ...(testAccount ? { testAccount: true } : {}) } });
    return {
      userId: data.user_id, role: data.role, email, fullName: data.display_name, jobTitle: data.job_title,
      accountCreated: !!password, credentialsSent, alreadyMember: false, ...(testAccount ? { testAccount: true } : {}),
      message: testAccount
        ? `Test account created (@${TEST_EMAIL_DOMAIN}): no e-mail was sent.`
        : credentialsSent
        ? (password ? 'Account created. We e-mailed their login details.' : 'They already had a Raqimo account; we e-mailed them that they were added.')
        : 'Account created, but the e-mail could not be sent. Ask them to use “Forgot password” on the sign-in page.',
    };
  }

  /** Owner/admin updates a member's name or job title. */
  async updateMemberProfile(token: string, businessId: string, actorId: string, userId: string, dto: { displayName?: string; jobTitle?: string | null }) {
    const patch: Record<string, unknown> = {};
    if (dto.displayName !== undefined) patch.display_name = dto.displayName;
    if (dto.jobTitle !== undefined) patch.job_title = dto.jobTitle;
    if (!Object.keys(patch).length) throw new BadRequestException('Nothing to update.');
    const { data, error } = await this.supabase.admin().from('business_members').update(patch)
      .eq('business_id', businessId).eq('user_id', userId).select('user_id, role, display_name, job_title').maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Team member not found.');
    this.audit.record({ businessId, userId: actorId, action: 'team.member_update', entity: 'business_members', entityId: userId, details: patch });
    return { userId: data.user_id, role: data.role, fullName: data.display_name, jobTitle: data.job_title };
  }

  /** Change a member's role. The owner role is immutable; nobody re-roles themselves. */
  async changeRole(token: string, businessId: string, actorId: string, targetUserId: string, dto: ChangeRoleDto) {
    const target = await this.member(token, businessId, targetUserId);
    if (target.role === 'owner') throw new ForbiddenException('The owner role cannot be changed.');
    if (targetUserId === actorId) throw new ForbiddenException('You cannot change your own role.');

    const { data, error } = await this.supabase.admin()
      .from('business_members')
      .update({ role: dto.role })
      .eq('business_id', businessId)
      .eq('user_id', targetUserId)
      .select('user_id, role')
      .single();
    if (error) throw dbError(error);
    this.audit.record({ businessId, userId: actorId, action: 'team.role', entity: 'business_members', entityId: targetUserId, details: { from: target.role, to: dto.role } });
    return data;
  }

  /** Remove a member. The owner cannot be removed; nobody removes themselves here. */
  async removeMember(token: string, businessId: string, actorId: string, targetUserId: string) {
    const target = await this.member(token, businessId, targetUserId);
    if (target.role === 'owner') throw new ForbiddenException('The business owner cannot be removed.');
    if (targetUserId === actorId) throw new ForbiddenException('You cannot remove yourself. Ask the owner or another admin.');

    const { error } = await this.supabase.admin()
      .from('business_members')
      .delete()
      .eq('business_id', businessId)
      .eq('user_id', targetUserId);
    if (error) throw dbError(error);
    this.audit.record({ businessId, userId: actorId, action: 'team.remove', entity: 'business_members', entityId: targetUserId, details: { role: target.role } });
    return { userId: targetUserId, removed: true };
  }

  private async member(token: string, businessId: string, userId: string) {
    const { data, error } = await this.supabase.forUser(token)
      .from('business_members').select('role')
      .eq('business_id', businessId).eq('user_id', userId).maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('That person is not a member of this business.');
    return data;
  }
}

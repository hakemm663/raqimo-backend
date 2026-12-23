import {
  BadRequestException,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SupabaseService } from '../../supabase/supabase.service';
import { BusinessRole, ROLES_KEY } from '../decorators/roles.decorator';

/**
 * Resolves which business the request is about, confirms the caller belongs to
 * it, and optionally enforces a minimum role set via @Roles().
 *
 * The membership check uses the caller's own JWT, so Postgres RLS answers it —
 * not application code. The guard's job is to return clean 403/400 responses
 * and stamp req.businessId / req.businessRole for downstream use.
 */
@Injectable()
export class BusinessScopeGuard implements CanActivate {
  private static readonly UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  constructor(
    private readonly supabase: SupabaseService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest();

    const businessId: string | undefined =
      req.params?.businessId ?? req.headers?.['x-business-id'] ?? req.body?.businessId;

    if (!businessId) {
      // `code` is for the client's code, `message` may reach a person's screen.
      throw new BadRequestException({ code: 'business_required', message: 'Your business is still loading. Please try again.' });
    }

    if (!BusinessScopeGuard.UUID_RE.test(businessId)) {
      throw new BadRequestException('X-Business-Id is not a valid UUID.');
    }

    const db = this.supabase.forUser(req.user.accessToken);
    const { data, error } = await db
      .from('business_members')
      .select('role')
      .eq('business_id', businessId)
      .eq('user_id', req.user.id)
      .maybeSingle();

    if (error) throw new ForbiddenException('Could not verify access to this business.');
    if (!data) throw new ForbiddenException('You are not a member of this business.');

    req.businessId = businessId;
    req.businessRole = data.role as BusinessRole;

    // ── @Roles() enforcement ─────────────────────────────────────────────────
    const requiredRoles = this.reflector.getAllAndOverride<BusinessRole[] | undefined>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (requiredRoles && requiredRoles.length > 0) {
      // Ladder: owner > admin > accountant > viewer. A ladder member passes if
      // their rank is at least the lowest ladder rank listed. Employee roles
      // (sales, courier, staff) have no rank: they pass only when named. The
      // owner is ALWAYS allowed — never locked out of their own business.
      const ROLE_RANK: Partial<Record<BusinessRole, number>> = {
        owner: 4,
        admin: 3,
        accountant: 2,
        viewer: 1,
      };
      const role = req.businessRole as BusinessRole;
      const callerRank = ROLE_RANK[role];
      const ladderRanks = requiredRoles.map((r) => ROLE_RANK[r]).filter((n): n is number => n !== undefined);
      const minRequiredRank = ladderRanks.length ? Math.min(...ladderRanks) : Number.POSITIVE_INFINITY;
      const allowed =
        role === 'owner' ||
        requiredRoles.includes(role) ||
        (role === 'cashier' && requiredRoles.includes('staff')) ||
        (callerRank !== undefined && callerRank >= minRequiredRank);
      if (!allowed) {
        throw new ForbiddenException(
          `This action requires one of: ${requiredRoles.join(', ')}. Your role is ${req.businessRole}.`,
        );
      }
    }

    return true;
  }
}

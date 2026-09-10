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
      throw new BadRequestException(
        'No business selected. Send the X-Business-Id header or use a /businesses/:businessId/… route.',
      );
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
      const ROLE_RANK: Record<BusinessRole, number> = {
        owner: 4,
        admin: 3,
        accountant: 2,
        viewer: 1,
      };
      // Allow if the member holds any of the explicitly listed roles
      const allowed = requiredRoles.includes(req.businessRole as BusinessRole);
      if (!allowed) {
        throw new ForbiddenException(
          `This action requires one of: ${requiredRoles.join(', ')}. Your role is ${req.businessRole}.`,
        );
      }
      void ROLE_RANK; // suppress unused-var lint; kept for future ordered checks
    }

    return true;
  }
}

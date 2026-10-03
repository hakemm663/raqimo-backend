import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * Rate limiting keyed on WHO is calling:
 *   - signed-in requests → the user id (so a family sharing one Wi-Fi, or an
 *     office behind one NAT, doesn't share a single bucket);
 *   - anonymous requests (public invoice links, contact form, webhooks) → the
 *     client IP as reported by the hosting edge.
 *
 * On Vercel every request reaches the function from Vercel's own network, so
 * `req.ip` would put ALL users in one bucket. `x-real-ip` is set by Vercel's
 * edge to the connecting client's address and cannot be supplied by the client.
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  protected async getTracker(req: Record<string, any>): Promise<string> {
    if (req.user?.id) return `u:${req.user.id}`;
    const realIp = (req.headers?.['x-real-ip'] as string | undefined)?.trim();
    return `ip:${realIp || req.ip || 'unknown'}`;
  }

  protected getRequestResponse(context: ExecutionContext) {
    const http = context.switchToHttp();
    return { req: http.getRequest(), res: http.getResponse() };
  }
}

/** Client IP for logging/abuse controls (same source as the throttler). */
export function clientIp(req: Record<string, any>): string | null {
  const realIp = (req.headers?.['x-real-ip'] as string | undefined)?.trim();
  if (realIp) return realIp;
  const fwd = (req.headers?.['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim();
  return fwd || req.ip || null;
}

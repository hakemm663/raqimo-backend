import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createRemoteJWKSet, jwtVerify, JWTVerifyResult, errors as joseErrors } from 'jose';
import { loadEnv } from '../../config/env';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';

/**
 * Verifies Supabase JWTs locally using the project's JWKS endpoint.
 *
 * Why local verification instead of auth.getUser()?
 *   auth.getUser() makes a network round trip to Supabase on every request.
 *   Supabase tokens are signed RS256 JWTs. We can verify the signature with
 *   the public JWKS, which jose caches in memory and refreshes automatically
 *   when a token arrives with an unknown kid.
 *
 * Result: zero extra network calls on the hot path, sub-millisecond auth.
 */
@Injectable()
export class SupabaseAuthGuard implements CanActivate {
  private readonly logger = new Logger(SupabaseAuthGuard.name);
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;

  constructor(private readonly reflector: Reflector) {
    const env = loadEnv();
    this.jwks = createRemoteJWKSet(new URL(env.SUPABASE_JWKS_URL));
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest();
    const header: string | undefined = req.headers?.authorization;

    if (!header?.startsWith('Bearer ')) {
      throw new UnauthorizedException(
        'Missing bearer token. Sign in with Supabase and send the access token.',
      );
    }

    const token = header.slice('Bearer '.length).trim();

    let result: JWTVerifyResult;
    try {
      result = await jwtVerify(token, this.jwks, {
        // Supabase tokens: aud is "authenticated" for real users
        audience: 'authenticated',
      });
    } catch (err) {
      if (err instanceof joseErrors.JWTExpired) {
        throw new UnauthorizedException('Session expired. Sign in again.');
      }
      if (
        err instanceof joseErrors.JWTClaimValidationFailed ||
        err instanceof joseErrors.JWSSignatureVerificationFailed ||
        err instanceof joseErrors.JWSInvalid ||
        err instanceof joseErrors.JWTInvalid
      ) {
        throw new UnauthorizedException('Invalid session token.');
      }
      // JWKS fetch failure, key rotation race, etc — log and surface
      this.logger.error('JWT verification failed', err instanceof Error ? err.message : String(err));
      throw new UnauthorizedException('Could not verify your session. Try again.');
    }

    const payload = result.payload;
    const sub = payload.sub;
    const email = payload.email as string | undefined;

    if (!sub) throw new UnauthorizedException('Token has no subject.');

    req.user = { id: sub, email, accessToken: token };
    return true;
  }
}

import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const ID_RE = /^[A-Za-z0-9._-]{8,128}$/;

/**
 * Gives every request an id (honouring a sane incoming X-Request-Id from the
 * clients or Vercel), echoes it on the response, and writes one structured
 * access-log line per request. The id is included in every error body so a
 * user-reported problem can be found in the logs.
 *
 * Logged: method, route path (no query string — it can carry tokens), status,
 * duration, request id, user id, business id. Never: headers, bodies, tokens.
 */
@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  private readonly logger = new Logger('Access');

  use(req: Request, res: Response, next: NextFunction) {
    const incoming = (req.headers['x-request-id'] as string) || (req.headers['x-vercel-id'] as string) || '';
    const id = ID_RE.test(incoming) ? incoming : randomUUID();
    (req as any).requestId = id;
    res.setHeader('X-Request-Id', id);
    // Answers hold private business data: no browser or proxy may keep a copy. A public route that
    // wants caching (GET /public/stats) sets its own header later. A kept copy also broke the app:
    // the browser reused one made for app.raqmio.com on www.raqmio.com and refused it (CORS).
    res.setHeader('Cache-Control', 'no-store');

    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      const line = {
        requestId: id,
        method: req.method,
        path: (req.originalUrl || req.url || '').split('?')[0],
        status: res.statusCode,
        ms: Math.round(ms),
        userId: (req as any).user?.id ?? null,
        businessId: (req as any).businessId ?? null,
      };
      if (res.statusCode >= 500) this.logger.error(JSON.stringify(line));
      else if (res.statusCode >= 400) this.logger.warn(JSON.stringify(line));
      else this.logger.log(JSON.stringify(line));
    });
    next();
  }
}

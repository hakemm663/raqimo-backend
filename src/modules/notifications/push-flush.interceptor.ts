import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, from, mergeMap } from 'rxjs';
import { NotificationsService } from './notifications.service';

/** Upper bound the caller waits for pushes after a write (serverless can't push after responding). */
const FLUSH_BUDGET_MS = 1500;

/**
 * After a successful write (POST/PATCH/PUT/DELETE), push any notifications the
 * database just wrote for it — "your courier failed the delivery" reaches the
 * owner's phone within a second. Bounded so a slow FCM never slows the API;
 * whatever isn't pushed in time is delivered by the scheduled sweep.
 */
@Injectable()
export class PushFlushInterceptor implements NestInterceptor {
  constructor(private readonly notifications: NotificationsService) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const method = String(ctx.switchToHttp().getRequest()?.method ?? 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next.handle();
    return next.handle().pipe(
      mergeMap((value) =>
        from(
          Promise.race([
            this.notifications.pushPending(50).catch(() => 0),
            new Promise((r) => setTimeout(r, FLUSH_BUDGET_MS)),
          ]).then(() => value),
        ),
      ),
    );
  }
}

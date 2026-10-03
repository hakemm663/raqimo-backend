import {
  ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { Request, Response } from 'express';

/**
 * One response shape for every failure, so the Flutter and web clients have
 * exactly one error contract to handle:
 *
 *   { statusCode, code, message, requestId, path, timestamp }
 *
 * `code` is a stable machine-readable slug (e.g. "free_plan_limit",
 * "invoice_has_payments", "too_many_requests") the clients can switch on;
 * `message` is safe to show a user. Internal details (stack traces, SQL,
 * table names) are logged with the request id, never returned.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Http');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();
    const requestId = (req as any).requestId ?? null;

    const status =
      exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;

    let message: string | string[] = 'Something went wrong on our side. Please try again in a moment.';
    let code = 'internal_error';

    if (exception instanceof ThrottlerException) {
      code = 'too_many_requests';
      message = 'Too many requests. Please wait a moment and try again.';
    } else if (exception instanceof HttpException) {
      const body = exception.getResponse();
      if (typeof body === 'string') {
        message = body;
        code = exception.name;
      } else if (typeof body === 'object' && body !== null) {
        const b = body as Record<string, unknown>;
        message = (b.message as string | string[]) ?? exception.message;
        code = (b.error as string) ?? exception.name;
      }
      code = String(code)
        .replace(/Exception$/, '')
        .replace(/([a-z])([A-Z])/g, '$1_$2')
        .toLowerCase()
        .replace(/\s+/g, '_');
    } else {
      this.logger.error(
        `[${requestId}] Unhandled ${req.method} ${(req.originalUrl || req.url || '').split('?')[0]}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    res.status(status).json({
      statusCode: status,
      code,
      message,
      requestId,
      path: (req.originalUrl || req.url || '').split('?')[0],
      timestamp: new Date().toISOString(),
    });
  }
}

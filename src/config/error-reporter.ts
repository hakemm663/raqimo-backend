import { Logger } from '@nestjs/common';
import { loadEnv } from './env';

/**
 * Minimal, dependency-free error-reporting sink.
 *
 * Always logs the error. If ERROR_REPORTING_WEBHOOK_URL is configured it ALSO
 * best-effort POSTs a small JSON payload to that webhook (Slack incoming webhook,
 * a Sentry tunnel, or any custom collector — provider-agnostic, so no SDK is
 * added). It never throws and never blocks the caller: a failed report is logged
 * and swallowed. No secrets are ever included in the payload.
 *
 * Primary use today: scheduled jobs run with no user, so an unhandled failure is
 * otherwise only visible in the platform log drain. The AllExceptionsFilter can
 * reuse this same reporter for request-level 500s.
 */
const logger = new Logger('ErrorReporter');

export function reportError(
  context: string,
  err: unknown,
  extra?: Record<string, unknown>,
): void {
  const message = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error ? err.stack : undefined;
  logger.error(`[${context}] ${message}`, stack);

  let url: string | undefined;
  try {
    url = loadEnv().ERROR_REPORTING_WEBHOOK_URL;
  } catch {
    return; // config not loadable → log-only
  }
  if (!url) return;

  const payload = {
    source: 'raqimo-api',
    context,
    message,
    environment: process.env.NODE_ENV ?? 'development',
    region: process.env.VERCEL_REGION ?? null,
    commit: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
    at: new Date().toISOString(),
    ...(extra ?? {}),
  };

  // Fire-and-forget; a reporting failure must never affect the request/job.
  void fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch((e) => logger.warn(`error report delivery failed: ${(e as Error).message}`));
}

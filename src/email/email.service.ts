import { Injectable, Logger } from '@nestjs/common';
import { loadEnv } from '../config/env';

export interface SendEmailInput {
  to: string;
  toName?: string;
  subject: string;
  html: string;
  /** Plain-text fallback. Generated from `html` when omitted. */
  text?: string;
  /** Reply-To address (e.g. the person who filled the contact form). */
  replyTo?: string;
  replyToName?: string;
}

/**
 * Addresses that can never receive mail: the domains reserved for tests and
 * documentation (RFC 2606 / 6761). Mailjet retries them for days and every
 * bounce lowers the delivery rate of real customers' mail.
 */
export function isReservedAddress(email: string): boolean {
  const domain = email.trim().toLowerCase().split('@').pop() ?? '';
  return /(^|\.)(test|example|invalid|localhost)$/.test(domain) || /(^|\.)example\.(com|net|org)$/.test(domain);
}

/**
 * Transactional email via Mailjet's Send API v3.1.
 *
 * This is the ONLY place the backend sends mail, and it is used exclusively for
 * non-auth messages: the contact form (support inbox + auto-reply), the
 * account-deletion OTP/confirmation, and privacy acknowledgements. Auth emails
 * (sign-up, password-reset OTP, magic links) are sent by Supabase Auth directly
 * between the client and Supabase — see docs/AUTH_SETUP.md — and must never be
 * re-implemented here.
 *
 * Mirrors NotificationsService: it self-disables gracefully when MAILJET_* env
 * is absent so the server boots without email configured. `send()` never throws
 * on a delivery failure — callers treat email as best-effort and must not fail a
 * request because mail could not be sent. It returns whether the message was
 * accepted so a flow that genuinely depends on delivery (deletion OTP) can react.
 *
 * Secrets (MAILJET_API_KEY / MAILJET_SECRET_KEY) live only in env and are never
 * logged.
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly env = loadEnv();
  private readonly endpoint = 'https://api.mailjet.com/v3.1/send';

  /** Last delivery failure in this instance (no addresses) — surfaced by /health for diagnosis. */
  lastFailure: { at: string; status: number; reason: string | null } | null = null;

  /** Mailjet error body → "ErrorIdentifier: message" with every e-mail address masked. */
  static mailjetReason(body: string): string | null {
    try {
      const j = JSON.parse(body);
      const e = j?.Messages?.[0]?.Errors?.[0] ?? j;
      const text = [e?.ErrorIdentifier ?? e?.ErrorCode, e?.ErrorMessage].filter(Boolean).join(': ');
      return text ? text.replace(/[^\s@"']+@[^\s@"']+/g, '***@***').slice(0, 200) : null;
    } catch { return null; }
  }

  /** True when Mailjet credentials are configured and mail can actually be sent. */
  get enabled(): boolean {
    return !!(this.env.MAILJET_API_KEY && this.env.MAILJET_SECRET_KEY);
  }

  private authHeader(): string {
    const basic = Buffer.from(`${this.env.MAILJET_API_KEY}:${this.env.MAILJET_SECRET_KEY}`).toString('base64');
    return `Basic ${basic}`;
  }

  private static htmlToText(html: string): string {
    return html
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<br\s*\/?>(?=)/gi, '\n')
      .replace(/<\/(p|div|tr|h[1-6]|li)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /**
   * Send one message. Returns true if Mailjet accepted it, false otherwise
   * (including when email is disabled). Never throws.
   */
  async send(input: SendEmailInput): Promise<boolean> {
    if (!this.enabled) {
      this.logger.warn(
        `Email disabled (set MAILJET_API_KEY + MAILJET_SECRET_KEY) — dropped "${input.subject}" to ${this.mask(input.to)}`,
      );
      return false;
    }

    if (isReservedAddress(input.to)) {
      this.logger.debug(`Skipped "${input.subject}": reserved test address`);
      return true;
    }

    const message: Record<string, unknown> = {
      From: { Email: this.env.MAIL_FROM_EMAIL, Name: this.env.MAIL_FROM_NAME },
      To: [{ Email: input.to, Name: input.toName || input.to }],
      Subject: input.subject,
      HTMLPart: input.html,
      TextPart: input.text ?? EmailService.htmlToText(input.html),
    };
    if (input.replyTo) {
      message.ReplyTo = { Email: input.replyTo, Name: input.replyToName || input.replyTo };
    }

    try {
      const res = await fetch(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: this.authHeader() },
        body: JSON.stringify({ Messages: [message] }),
      });
      if (!res.ok) {
        // Mailjet's error identifier says WHY (sender not validated, bad key, blocked…).
        // Its messages can echo addresses, so every address is masked before logging.
        const why = EmailService.mailjetReason(await res.text().catch(() => ''));
        this.lastFailure = { at: new Date().toISOString(), status: res.status, reason: why };
        this.logger.error(`Mailjet send failed (${res.status}${why ? `: ${why}` : ''}) for "${input.subject}" → ${this.mask(input.to)}`);
        return false;
      }
      this.logger.debug(`Email sent: "${input.subject}" → ${this.mask(input.to)}`);
      return true;
    } catch (err) {
      this.logger.error(`Mailjet request errored for "${input.subject}": ${(err as Error).message}`);
      return false;
    }
  }

  /** Mask an address in logs: hakem…@gmail.com → h***@gmail.com. */
  private mask(email: string): string {
    const [local, domain] = email.split('@');
    if (!domain) return '***';
    return `${local.slice(0, 1)}***@${domain}`;
  }
}

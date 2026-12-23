import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { createHash, randomInt } from 'node:crypto';
import { SupabaseService } from '../../supabase/supabase.service';
import { EmailService } from '../../email/email.service';
import { loadEnv } from '../../config/env';
import {
  AccountDeletionConfirmDto,
  AccountDeletionRequestDto,
  ContactDto,
  TOPIC_MAP,
} from './support.dto';
import {
  contactAutoReply,
  contactSupportNotification,
  deletionDone,
  deletionOtp,
  privacyAck,
} from './support.emails';
import { runInBackground } from '../../common/background';

/**
 * Public support surface for the marketing/trust site:
 *   - POST /contact              — store + notify support + auto-reply
 *   - POST /account-deletion/*   — OTP-verified, web-initiated deletion
 *
 * Everything here is unauthenticated, so all DB access goes through SECURITY
 * DEFINER RPCs (anon client), never a raw table. The single exception is the
 * final, destructive deletion step, which the DB grants to the service role
 * ONLY and which the backend reaches only after the OTP has been verified.
 */
@Injectable()
export class SupportService {
  private readonly logger = new Logger(SupportService.name);
  private readonly env = loadEnv();

  constructor(
    private readonly supabase: SupabaseService,
    private readonly email: EmailService,
  ) {}

  // ── Contact form ──────────────────────────────────────────────────────────

  async contact(dto: ContactDto, ip: string | null, userAgent: string | null) {
    // Honeypot: a filled company_website means a bot. Silently accept and drop —
    // no store, no email — so the bot cannot tell it was caught.
    if (dto.company_website && dto.company_website.trim().length > 0) {
      this.logger.debug('Contact honeypot tripped — dropped silently.');
      return { ok: true };
    }

    const topic = TOPIC_MAP[dto.topic];
    if (!topic) throw new BadRequestException('Unknown topic.');

    // Service role: the RPC is closed to anon so the rate limit and the stored
    // IP cannot be bypassed by calling PostgREST directly with the public key.
    const db = this.supabase.admin();
    const { error } = await db.rpc('submit_contact_message', {
      p_name: dto.name,
      p_email: dto.email,
      p_topic: topic,
      p_message: dto.message,
      p_locale: dto.locale,
      p_ip: ip,
      p_user_agent: userAgent,
    });

    if (error) {
      if (error.message?.includes('rate_limited')) {
        throw new HttpException(
          { message: 'Too many messages. Please try again later.' },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      if (error.message?.includes('invalid_topic')) {
        throw new BadRequestException('Unknown topic.');
      }
      this.logger.error(`Contact store failed: ${error.message}`);
      throw new BadRequestException('Could not send your message. Please try again.');
    }

    // Emails are best-effort: the message is already stored, so a mail hiccup
    // must not turn into a 500 for the visitor.
    runInBackground('support.contactEmails', () => this.sendContactEmails(dto, topic, ip));

    return { ok: true };
  }

  private async sendContactEmails(
    dto: ContactDto,
    topic: 'support' | 'sales' | 'privacy' | 'account_deletion' | 'other',
    ip: string | null,
  ) {
    try {
      const notify = contactSupportNotification({
        name: dto.name,
        email: dto.email,
        topicLabel: dto.topic,
        message: dto.message,
        locale: dto.locale,
        ip,
      });
      await this.email.send({
        to: this.env.SUPPORT_INBOX_EMAIL,
        subject: notify.subject,
        html: notify.html,
        replyTo: dto.email,
        replyToName: dto.name,
      });

      // Privacy requests get a specific acknowledgement; everything else gets the
      // generic auto-reply. Both confirm receipt in the sender's language.
      const reply = topic === 'privacy'
        ? privacyAck(dto.name, dto.locale)
        : contactAutoReply(dto.name, dto.locale);
      await this.email.send({ to: dto.email, toName: dto.name, subject: reply.subject, html: reply.html });
    } catch (err) {
      this.logger.warn(`Contact emails skipped: ${(err as Error).message}`);
    }
  }

  // ── Account deletion (web-initiated, OTP-verified) ────────────────────────

  /** SHA-256 of pepper:email:code. The pepper is a server secret, so the stored
   * hash cannot be reproduced by anyone calling the RPCs with the public key. */
  private otpHash(email: string, code: string): string {
    const pepper = this.env.SUPABASE_SERVICE_ROLE_KEY || 'raqimo-dev-pepper';
    return createHash('sha256').update(`${pepper}:${email.toLowerCase()}:${code}`).digest('hex');
  }

  async requestAccountDeletion(dto: AccountDeletionRequestDto, ip: string | null, userAgent: string | null) {
    const locale = dto.locale ?? 'en';
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const otpHash = this.otpHash(dto.email, code);

    // Service role: this RPC reveals whether an account exists, so it is
    // closed to anon; the API always answers with the same generic message.
    const db = this.supabase.admin();
    const { data, error } = await db.rpc('create_account_deletion_request', {
      p_email: dto.email,
      p_otp_hash: otpHash,
      p_ip: ip,
      p_ua: userAgent,
    });

    if (error) {
      if (error.message?.includes('rate_limited')) {
        throw new HttpException(
          { message: 'Too many requests. Please try again later.' },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      this.logger.error(`Deletion request failed: ${error.message}`);
      throw new BadRequestException('Could not start the deletion request. Please try again.');
    }

    // Only email a code when the account actually exists — but always return the
    // same generic response so the endpoint never reveals whether an email is
    // registered.
    if ((data as any)?.user_exists) {
      const mail = deletionOtp(code, locale);
      runInBackground('support.email', () => this.email.send({ to: dto.email, subject: mail.subject, html: mail.html }));
    } else {
      this.logger.debug('Deletion requested for a non-existent account — no email sent.');
    }

    return {
      ok: true,
      message:
        locale === 'ar'
          ? 'إذا كان هناك حساب بهذا البريد، فقد أرسلنا رمز تأكيد إليه.'
          : 'If an account exists for that email, we have sent it a confirmation code.',
    };
  }

  async confirmAccountDeletion(dto: AccountDeletionConfirmDto) {
    const locale = dto.locale ?? 'en';
    const otpHash = this.otpHash(dto.email, dto.code);

    // Verify (non-destructive). Service role: closed to anon so attempts can
    // only be made through this rate-limited endpoint.
    const { data: verifyRes, error: verifyErr } = await this.supabase.admin().rpc('verify_account_deletion_otp', {
      p_email: dto.email,
      p_otp_hash: otpHash,
    });
    if (verifyErr) {
      this.logger.error(`Deletion verify failed: ${verifyErr.message}`);
      throw new BadRequestException('Could not verify the code. Please try again.');
    }
    if (!(verifyRes as any)?.verified) {
      const reason = (verifyRes as any)?.reason;
      const msg =
        reason === 'expired' || reason === 'too_many_attempts'
          ? locale === 'ar'
            ? 'انتهت صلاحية الرمز. الرجاء طلب رمز جديد.'
            : 'That code has expired. Please request a new one.'
          : locale === 'ar'
            ? 'رمز غير صحيح.'
            : 'Invalid code.';
      throw new BadRequestException(msg);
    }

    const requestId = (verifyRes as any).request_id as string;

    // Destructive step: service-role RPC, reachable only after verification.
    // This is the one place a public flow crosses into admin() — deliberately,
    // and only for a freshly OTP-verified request. See the migration header.
    const { data: delRes, error: delErr } = await this.supabase.admin().rpc('perform_account_deletion', {
      p_request_id: requestId,
    });
    if (delErr) {
      this.logger.error(`Deletion perform failed: ${delErr.message}`);
      throw new BadRequestException('Could not complete the deletion. Please contact support.');
    }

    const mail = deletionDone(locale);
    runInBackground('support.email', () => this.email.send({ to: dto.email, subject: mail.subject, html: mail.html }));

    return { deleted: !!(delRes as any)?.deleted };
  }
}

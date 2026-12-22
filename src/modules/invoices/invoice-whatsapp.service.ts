import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { AuditService } from '../../common/audit/audit.service';
import { SocialService } from '../social/social.service';
import { GraphError } from '../social/meta';
import { phoneKey } from '../social/webhook-parse';
import { loadEnv } from '../../config/env';
import { reminderText } from './invoice-reminders.service';
import { businessToday } from '../../common/time/business-date';

/** 24 h customer-service window (developers.facebook.com/docs/whatsapp/cloud-api/guides/send-messages). */
const WINDOW_MS = 24 * 3600_000;
export type InvoiceWhatsAppKind = 'reminder' | 'invoice';
export const REMIND_ROLES = ['owner', 'admin', 'accountant', 'sales'] as const;

/**
 * Meta error → the stable `code` the web reads (raqimo-web src/lib/api.ts reads only the top-level `code`).
 * Codes: developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes —
 * 132001 template missing / not approved in that language; 132015 paused; 132016 disabled;
 * 131049 / 131056 / 130429 / 80007 sending limits; 131047 outside the 24 h window.
 */
export function waErrorCode(e: unknown): string {
  const code = e instanceof GraphError ? e.code : undefined;
  if (code === 132001) return 'template_missing';
  if (code === 132015 || code === 132016 || code === 132007) return 'template_not_approved';
  if (code === 132000 || code === 132012) return 'template_params_mismatch';
  if (code === 131049 || code === 131056 || code === 130429 || code === 80007) return 'limit_reached';
  if (code === 131047) return 'window_closed';
  return e instanceof GraphError ? e.reason : 'send_failed';
}

const fail = (Cls: new (body: any) => HttpException, code: string, message: string, extra: Record<string, unknown> = {}) =>
  new Cls({ code, error: code, message, ...extra });

/**
 * Invoices and payment reminders sent from the business's OWN WhatsApp Business number, through the
 * Social Inbox (owner requirement 22 Dec): inside the 24 h window a free-form text from the person
 * (as them, RLS); outside it the business's approved payment-reminder template (settings). The message
 * lands in that customer's inbox conversation (created / linked when missing), is logged on the invoice
 * timeline and in the audit log. One reminder per invoice per day. Used by POST /invoices/:id/remind,
 * POST /invoices/:id/send-whatsapp and the AI tool send_payment_reminder.
 */
@Injectable()
export class InvoiceWhatsAppService {
  private readonly log = new Logger('InvoiceWhatsApp');
  /** Sends in flight on this instance (business:invoice:kind:day) — a double click never sends twice. */
  private readonly inflight = new Set<string>();
  constructor(private readonly supabase: SupabaseService, private readonly social: SocialService, private readonly audit: AuditService) {}

  async send(token: string, userId: string, b: string, invoiceId: string, kind: InvoiceWhatsAppKind, opts: { role?: string; actor?: 'user' | 'ai' } = {}) {
    if (opts.role !== undefined && !(REMIND_ROLES as readonly string[]).includes(opts.role)) {
      throw fail(ForbiddenException, 'forbidden', 'Your role cannot message customers about invoices.');
    }
    const db = this.supabase.forUser(token);
    const { data: inv, error } = await db.from('invoices')
      .select('id, invoice_number, total, amount_paid, due_date, status, currency, public_share_token, customer_id, customer:customers(id, name, phone)')
      .eq('business_id', b).eq('id', invoiceId).maybeSingle();
    if (error || !inv) throw new NotFoundException('Invoice not found.');
    if (inv.status === 'void') throw fail(BadRequestException, 'invoice_void', 'This invoice is void.');
    if (inv.status === 'paid') throw fail(BadRequestException, 'invoice_paid', 'This invoice is already paid — no reminder needed.');
    if (inv.status === 'draft') throw fail(BadRequestException, 'invoice_draft', 'Send the invoice first — a draft has no customer link.');

    const ch = await this.requireChannel(token, b);

    const customer = (inv.customer as any) ?? {};
    const to = phoneKey(customer.phone);
    if (!to) throw fail(BadRequestException, 'no_customer_phone', 'Add the customer\'s WhatsApp number first.');

    const today = businessToday();
    const eventKind = kind === 'reminder' ? 'manual_reminder' : 'invoice_whatsapp';
    // The day marker is read and written with admin() pinned to this business + invoice, AFTER the caller's
    // RLS read of the invoice above: invoice_events inserts are owner/admin/accountant-only in RLS, so a
    // sales user's marker would be refused and every click would send (and Meta would bill) again.
    const marker = () => this.supabase.admin().from('invoice_events');
    const { data: prior } = await marker().select('meta').eq('business_id', b).eq('invoice_id', inv.id)
      .eq('type', 'delivered').eq('channel', 'whatsapp').eq('meta->>kind', eventKind).eq('meta->>day', today).limit(1);
    if (prior?.length) {
      return { sent: true, alreadySentToday: true, mode: (prior[0] as any).meta?.mode ?? 'text', conversationId: (prior[0] as any).meta?.conversation_id ?? null, status: 'sent' };
    }
    const lockKey = `${b}:${inv.id}:${eventKind}:${today}`;
    if (this.inflight.has(lockKey)) return { sent: true, alreadySentToday: true, mode: 'text', conversationId: null, status: 'sending' };
    this.inflight.add(lockKey);
    try {
      return await this.deliver(token, userId, b, db, inv, ch, kind, eventKind, today, opts, marker);
    } finally {
      this.inflight.delete(lockKey);
    }
  }

  /** 409 whatsapp_not_connected when the business has no active WhatsApp channel (the web falls back to wa.me / share). */
  async requireChannel(token: string, b: string): Promise<{ id: string }> {
    const ch = await this.whatsappChannel(this.supabase.forUser(token), b);
    if (!ch) throw fail(ConflictException, 'whatsapp_not_connected', 'Connect WhatsApp in Channels to send from Raqimo.', { fallback: 'wa_link' });
    return ch;
  }

  private async deliver(token: string, userId: string, b: string, db: ReturnType<SupabaseService['forUser']>, inv: any, ch: { id: string },
    kind: InvoiceWhatsAppKind, eventKind: string, today: string, opts: { actor?: 'user' | 'ai' }, marker: () => any) {
    const customer = (inv.customer as any) ?? {};
    const to = phoneKey(customer.phone) as string;
    const base = this.publicBase();
    const link = `${base}/i/${inv.public_share_token}`;
    const balance = Number(inv.total) - Number(inv.amount_paid);
    const { data: biz } = await db.from('businesses').select('name').eq('id', b).maybeSingle();
    const { data: settings } = await db.from('invoice_reminder_settings').select('language, whatsapp_template, whatsapp_language, whatsapp_channel_id')
      .eq('business_id', b).maybeSingle().then((r: any) => r, () => ({ data: null }));
    const lang: 'ar' | 'en' = (settings as any)?.language === 'en' ? 'en' : 'ar';
    const due = String(inv.due_date ?? '');
    const offsetDays = due ? Math.round((Date.parse(today) - Date.parse(due)) / 86_400_000) : 0;
    const t = reminderText({
      id: '', channel: 'whatsapp', to, offsetDays, businessId: b, invoiceId: inv.id, invoiceNumber: inv.invoice_number, balance,
      currency: inv.currency ?? 'EGP', dueDate: due || '—', shareToken: inv.public_share_token, customerId: inv.customer_id, customerName: customer.name ?? '',
      businessName: (biz as any)?.name ?? 'Raqimo', businessEmail: null, language: lang,
      whatsappChannelId: ch.id, whatsappTemplate: (settings as any)?.whatsapp_template ?? null, whatsappLanguage: (settings as any)?.whatsapp_language ?? lang,
    }, link);

    const { data: conv } = await db.from('social_conversations').select('id, last_inbound_at').eq('business_id', b).eq('channel_id', ch.id).eq('external_user_id', to).maybeSingle();
    const open = !!conv?.last_inbound_at && Date.now() - Date.parse(conv.last_inbound_at) < WINDOW_MS;
    let mode: 'text' | 'template';
    let conversationId: string;
    let messageId: string | null = null;
    try {
      if (open && conv) {
        mode = 'text';
        const msg: any = await this.social.send(token, userId, b, conv.id, kind === 'invoice' ? invoiceText(lang, customer.name ?? '', inv.invoice_number, t.params[2], due, link, (biz as any)?.name ?? '') : t.text);
        conversationId = conv.id; messageId = msg?.id ?? null;
      } else {
        mode = 'template';
        const template = (settings as any)?.whatsapp_template;
        if (!template) throw fail(BadRequestException, 'template_missing', 'Outside the 24-hour window WhatsApp needs your approved payment-reminder template. Pick it in Settings → Payment reminders.');
        const r = await this.social.sendSystemTemplate({ businessId: b, channelId: ch.id, to, template, language: (settings as any)?.whatsapp_language ?? lang,
          params: t.params, customerId: inv.customer_id, displayName: customer.name ?? null });
        conversationId = r.conversationId;
      }
    } catch (e) {
      if (e instanceof HttpException && (e.getResponse() as any)?.code) throw e;
      const code = e instanceof HttpException ? String((e.getResponse() as any)?.error ?? 'send_failed') : waErrorCode(e);
      const mapped = code === 'rate_limited' ? 'limit_reached' : code;
      this.log.warn(`invoice WhatsApp ${kind} failed: ${mapped}`);
      throw fail(BadRequestException, mapped, MESSAGES[mapped] ?? 'WhatsApp did not accept the message. Try again later.');
    }

    await marker().insert({ business_id: b, invoice_id: inv.id, type: 'delivered', channel: 'whatsapp',
      meta: { kind: eventKind, day: today, mode, conversation_id: conversationId, actor: opts.actor ?? 'user' } })
      .then(({ error: e }: any) => { if (e) this.log.warn(`invoice event log failed: ${e.code}`); });
    this.audit.record({ businessId: b, userId: opts.actor === 'ai' ? null : userId, action: `invoice.whatsapp_${kind}`, entity: 'invoices', entityId: inv.id,
      details: { mode, conversationId, actor: opts.actor ?? 'user', ...(opts.actor === 'ai' ? { confirmedBy: userId } : {}) } });
    return { sent: true, alreadySentToday: false, mode, conversationId, messageId, status: mode === 'template' ? 'queued' : 'sent' };
  }

  /** Has this business an active WhatsApp channel? (the web shows the wa.me fallback up front when not). */
  private async whatsappChannel(db: ReturnType<SupabaseService['forUser']>, b: string): Promise<{ id: string } | null> {
    const { data } = await db.from('social_channels').select('id, status, platform').eq('business_id', b).eq('platform', 'whatsapp').eq('status', 'active').limit(5);
    const list = (data ?? []) as { id: string }[];
    if (!list.length) return null;
    const { data: s } = await db.from('invoice_reminder_settings').select('whatsapp_channel_id').eq('business_id', b).maybeSingle().then((r: any) => r, () => ({ data: null }));
    return list.find((c) => c.id === (s as any)?.whatsapp_channel_id) ?? list[0];
  }

  /** The customer link must be the production domain in production, never localhost. */
  private publicBase(): string {
    const env = loadEnv();
    const base = String(env.APP_PUBLIC_URL ?? '').replace(/\/$/, '');
    if (env.NODE_ENV === 'production' && (!/^https:\/\//.test(base) || /\/\/(localhost|127\.|0\.0\.0\.0)/.test(base))) {
      throw fail(ServiceUnavailableException, 'public_url_misconfigured', 'Invoice links are not configured on this server yet.');
    }
    return base;
  }
}

const MESSAGES: Record<string, string> = {
  template_missing: 'Your payment-reminder template is not on WhatsApp in this language. Check it in WhatsApp Manager.',
  template_not_approved: 'Your payment-reminder template is paused or not approved by WhatsApp yet.',
  template_params_mismatch: 'Your template\'s variables do not match the reminder ({{1}} name, {{2}} invoice, {{3}} amount, {{4}} due date, {{5}} link).',
  limit_reached: 'WhatsApp\'s sending limit was reached. Try again later.',
  window_closed: 'More than 24 hours passed since the customer\'s last message. WhatsApp only allows an approved template now.',
  token_expired: 'Reconnect WhatsApp in Channels.', permission_missing: 'Reconnect WhatsApp in Channels.',
  recipient_unavailable: 'This number is not on WhatsApp.', not_a_test_recipient: 'Meta only allows test numbers until the app is approved.',
};

/** In-window wording for a NEW invoice (a reminder uses reminderText). Pure. */
export function invoiceText(lang: 'ar' | 'en', name: string, number: string, amount: string, due: string, link: string, business: string): string {
  return lang === 'ar'
    ? [`مرحبًا ${name}،`, `فاتورتك ${number} بمبلغ ${amount}${due ? ` (تاريخ الاستحقاق ${due})` : ''}.`, `يمكنك عرضها والدفع من هنا: ${link}`, `شكرًا لك — ${business}`].join('\n\n')
    : [`Hello ${name},`, `Here is your invoice ${number} for ${amount}${due ? ` (due ${due})` : ''}.`, `View and pay it here: ${link}`, `Thank you — ${business}`].join('\n\n');
}

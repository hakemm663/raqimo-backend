import { Injectable, Logger } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { EmailService } from '../../email/email.service';
import { SocialService } from '../social/social.service';
import { GraphError } from '../social/meta';
import { dbError } from '../../common/db/db-error';
import { TableRepo, toColumns } from '../../common/db/table-repo';
import { loadEnv } from '../../config/env';
import { ListRemindersDto, ReminderSettingsDto } from './invoice-reminders.dto';

const COLS = {
  enabled: 'enabled', offsets: 'offsets', channels: 'channels', language: 'language', whatsappChannelId: 'whatsapp_channel_id',
  whatsappTemplate: 'whatsapp_template', whatsappLanguage: 'whatsapp_language', minBalance: 'min_balance',
} as const;
const DEFAULTS = { enabled: false, offsets: [-3, 0, 3, 7, 14], channels: ['email'], language: 'ar', whatsapp_channel_id: null,
  whatsapp_template: null, whatsapp_language: 'ar', min_balance: 0 };

/** What invoice_reminders_claim() returns for each reminder to send. */
export interface ClaimedReminder {
  id: string; channel: 'email' | 'whatsapp'; to: string; offsetDays: number; businessId: string; invoiceId: string;
  invoiceNumber: string; balance: number; currency: string; dueDate: string; shareToken: string; customerId: string;
  customerName: string; businessName: string; businessEmail: string | null; language: 'ar' | 'en';
  whatsappChannelId: string | null; whatsappTemplate: string | null; whatsappLanguage: string;
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const money = (n: number, cur: string) => `${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur}`;

/** The customer-facing wording. Pure — unit tested. */
export function reminderText(r: ClaimedReminder, link: string) {
  const amount = money(r.balance, r.currency);
  const ar = r.language === 'ar';
  const when = r.offsetDays < 0 ? (ar ? `مستحقة في ${r.dueDate}` : `due on ${r.dueDate}`)
    : r.offsetDays === 0 ? (ar ? 'مستحقة اليوم' : 'due today')
    : (ar ? `متأخرة منذ ${r.dueDate}` : `overdue since ${r.dueDate}`);
  const subject = ar ? `تذكير: الفاتورة ${r.invoiceNumber} من ${r.businessName} — ${amount}` : `Reminder: invoice ${r.invoiceNumber} from ${r.businessName} — ${amount}`;
  const lines = ar
    ? [`مرحبًا ${r.customerName}،`, `هذا تذكير ودي بأن الفاتورة ${r.invoiceNumber} بمبلغ ${amount} ${when}.`, `يمكنك عرضها والدفع من هنا: ${link}`, `إذا كنت قد دفعت بالفعل، تجاهل هذه الرسالة. شكرًا لك — ${r.businessName}`]
    : [`Hello ${r.customerName},`, `A friendly reminder that invoice ${r.invoiceNumber} for ${amount} is ${when}.`, `View and pay it here: ${link}`, `If you have already paid, please ignore this message. Thank you — ${r.businessName}`];
  const html = `<div dir="${ar ? 'rtl' : 'ltr'}" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6">`
    + lines.map((l) => `<p>${esc(l).replace(esc(link), `<a href="${esc(link)}">${esc(link)}</a>`)}</p>`).join('') + '</div>';
  return { subject, html, text: lines.join('\n\n'),
    /** WhatsApp template body parameters, in this order: {{1}} name, {{2}} invoice, {{3}} amount, {{4}} due date, {{5}} link. */
    params: [r.customerName, r.invoiceNumber, amount, r.dueDate, link] };
}

/** Automatic payment reminders: settings, the log, and the daily send. */
@Injectable()
export class InvoiceRemindersService {
  private readonly log = new Logger('InvoiceReminders');
  constructor(private readonly supabase: SupabaseService, private readonly email: EmailService, private readonly social: SocialService) {}

  async getSettings(token: string, b: string) {
    const { data, error } = await this.supabase.forUser(token).from('invoice_reminder_settings').select('*').eq('business_id', b).maybeSingle();
    if (error) throw dbError(error);
    return data ?? { business_id: b, ...DEFAULTS };
  }

  async putSettings(token: string, b: string, dto: ReminderSettingsDto) {
    const current = await this.getSettings(token, b);
    const { business_id: _b, updated_at: _u, updated_by: _ub, ...base } = current as any;
    const { data, error } = await this.supabase.forUser(token).from('invoice_reminder_settings')
      .upsert({ ...base, ...toColumns(dto, COLS), business_id: b }, { onConflict: 'business_id' }).select('*').single();
    if (error) throw dbError(error);
    return data;
  }

  list(token: string, b: string, q: ListRemindersDto) {
    return new TableRepo(this.supabase.forUser(token), 'invoice_reminders', b, 'Reminder not found.').list({
      select: '*, invoice:invoices(id, invoice_number, total, amount_paid, currency, due_date, customer:customers(id, name))',
      eq: { status: q.status, invoice_id: q.invoiceId, channel: q.channel },
      order: { column: 'created_at', ascending: false }, limit: q.limit, offset: q.offset,
    });
  }

  /** Daily job (service role): claim today's reminders, send each, record the outcome. Never throws per reminder. */
  async run(limit = 500) {
    const db = this.supabase.admin();
    const { data, error } = await db.rpc('invoice_reminders_claim', { p_limit: limit });
    if (error) throw dbError(error);
    const base = loadEnv().APP_PUBLIC_URL.replace(/\/$/, '');
    let sent = 0; let failed = 0;
    for (const r of (data ?? []) as ClaimedReminder[]) {
      const link = `${base}/i/${r.shareToken}`;
      const t = reminderText(r, link);
      let err: string | null = null;
      try {
        if (r.channel === 'email') {
          const ok = await this.email.send({ to: r.to, toName: r.customerName, subject: t.subject, html: t.html, text: t.text,
            replyTo: r.businessEmail ?? undefined, replyToName: r.businessName });
          if (!ok) err = 'email_not_sent';
        } else {
          if (!r.whatsappChannelId || !r.whatsappTemplate) err = 'whatsapp_not_configured';
          else await this.social.sendSystemTemplate({ businessId: r.businessId, channelId: r.whatsappChannelId, to: r.to,
            template: r.whatsappTemplate, language: r.whatsappLanguage, params: t.params, customerId: r.customerId, displayName: r.customerName });
        }
      } catch (e) {
        err = e instanceof GraphError ? e.reason : 'send_failed';
      }
      await db.from('invoice_reminders').update(err ? { status: 'failed', error: err } : { status: 'sent', sent_at: new Date().toISOString() }).eq('id', r.id);
      if (err) { failed++; continue; }
      sent++;
      await db.from('invoice_events').insert({ business_id: r.businessId, invoice_id: r.invoiceId, type: 'delivered', channel: r.channel,
        meta: { reminder: true, offset_days: r.offsetDays } });
    }
    if (failed) this.log.warn(`payment reminders: ${sent} sent, ${failed} failed`);
    return { sent, failed };
  }
}

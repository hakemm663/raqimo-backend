import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../../supabase/supabase.service';
import { loadEnv } from '../../../config/env';
import type { WhatsAppReminderDto } from '../ai.dto';

/** The wa.me reminder a person sends themselves, for a business with no WhatsApp number connected. */
@Injectable()
export class ReminderTextService {
  private readonly env = loadEnv();
  constructor(private readonly supabase: SupabaseService) {}

  async whatsAppReminder(token: string, businessId: string, dto: WhatsAppReminderDto) {
    const db = this.supabase.forUser(token);

    const { data: inv, error } = await db
      .from('invoices')
      .select(`
        id, invoice_number, total, amount_paid, due_date, status, currency, public_share_token,
        customer:customers(name, name_ar, phone),
        business:businesses(name, name_ar, phone, instapay_handle, wallet_number)
      `)
      .eq('id', dto.invoiceId)
      .eq('business_id', businessId)
      .maybeSingle();

    if (error || !inv) throw new NotFoundException('Invoice not found.');
    if (inv.status === 'void') throw new BadRequestException('Cannot send a reminder for a voided invoice.');
    if (inv.status === 'paid') throw new BadRequestException('Invoice is already fully paid.');

    const outstanding = Number(inv.total) - Number(inv.amount_paid);
    const lang = dto.language ?? 'ar';
    const isAr = lang === 'ar';

    const customer = (inv.customer as any) ?? {};
    const business = (inv.business as any) ?? {};
    const customerName = isAr ? (customer.name_ar || customer.name) : customer.name;
    const businessName = isAr ? (business.name_ar || business.name) : business.name;
    const dueDate = inv.due_date ?? 'N/A';
    const currency = (inv.currency as any) ?? 'EGP';

    // Build payment methods section
    const paymentLines: string[] = [];
    if (business.instapay_handle) {
      paymentLines.push(isAr
        ? `💳 إنستاباي: ${business.instapay_handle}`
        : `💳 InstaPay: ${business.instapay_handle}`);
    }
    if (business.wallet_number) {
      paymentLines.push(isAr
        ? `📱 فودافون كاش: ${business.wallet_number}`
        : `📱 Vodafone Cash: ${business.wallet_number}`);
    }
    const paymentSection = paymentLines.length
      ? (isAr ? '\n\nطرق الدفع:\n' : '\n\nPayment methods:\n') + paymentLines.join('\n')
      : '';

    const noteSection = dto.note ? `\n\n${dto.note}` : '';

    // Secure public link (token-based, unique per invoice). Only sent/partial/
    // overdue/paid invoices are publicly viewable — never a draft. This is the
    // ONLY correct customer link; never build /pay/<invoice_number> URLs.
    const payUrl = inv.status !== 'draft' && inv.public_share_token
      ? `${this.env.APP_PUBLIC_URL.replace(/\/$/, '')}/i/${inv.public_share_token}`
      : null;
    const linkSection = payUrl ? (isAr ? `\n\n🔗 عرض ودفع الفاتورة: ${payUrl}` : `\n\n🔗 View & pay: ${payUrl}`) : '';

    let message: string;
    if (isAr) {
      const isOverdue = inv.status === 'overdue';
      message = `السلام عليكم ${customerName} 👋

نذكركم بكل احترام بفاتورة رقم *${inv.invoice_number}* من ${businessName}.

💰 المبلغ المتبقي: *${outstanding.toFixed(2)} ${currency}*
📅 تاريخ الاستحقاق: *${dueDate}*${isOverdue ? ' *(متأخرة)*' : ''}${paymentSection}${linkSection}${noteSection}

نقدر تعاملكم الكريم 🙏
للاستفسار، تواصلوا معنا مباشرة.`;
    } else {
      const isOverdue = inv.status === 'overdue';
      message = `Hello ${customerName} 👋

This is a friendly reminder regarding invoice *${inv.invoice_number}* from ${businessName}.

💰 Outstanding: *${outstanding.toFixed(2)} ${currency}*
📅 Due date: *${dueDate}*${isOverdue ? ' *(Overdue)*' : ''}${paymentSection}${linkSection}${noteSection}

Thank you for your business 🙏
Please reach out if you have any questions.`;
    }

    const phone = customer.phone?.replace(/[^0-9]/g, '') ?? null;
    const whatsappUrl = phone
      ? `https://wa.me/${phone.startsWith('0') ? '2' + phone : phone}?text=${encodeURIComponent(message)}`
      : null;

    return {
      invoiceNumber: inv.invoice_number,
      customerName: customer.name,
      outstanding: Number(outstanding.toFixed(2)),
      currency,
      message,
      whatsappUrl,
      payUrl,
      phone: customer.phone ?? null,
    };
  }
}

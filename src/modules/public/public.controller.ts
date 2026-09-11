import { Controller, Get, NotFoundException, Param, Res } from '@nestjs/common';
import { ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { SupabaseService } from '../../supabase/supabase.service';
import { InvoicePdfService, InvoiceRenderData } from '../invoices/invoice-pdf.service';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Unauthenticated invoice view, for the link a business shares on WhatsApp.
 * Keyed on a 36-character random token and served by a Postgres function that
 * returns only customer-facing fields.
 */
@ApiTags('public')
@Controller('public')
export class PublicController {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly pdf: InvoicePdfService,
  ) {}

  @ApiOperation({ summary: 'View a shared invoice by its public token — no auth required (used for WhatsApp links)' })
  @ApiOkResponse({ description: 'Customer-facing invoice fields (no internal pricing logic exposed)' })
  @ApiNotFoundResponse({ description: 'Invoice not found or token invalid' })
  @Public()
  @Get('invoices/:token')
  async invoice(@Param('token') token: string) {
    // public_share_token is stored as text (UUID format with dashes).
    // UUID: 8-4-4-4-12 hex chars separated by dashes = 36 chars total.
    if (!UUID_RE.test(token)) throw new NotFoundException('Invoice not found.');
    const { data, error } = await this.supabase.anon().rpc('public_invoice', { p_token: token });
    if (error || !data) throw new NotFoundException('Invoice not found.');
    return data;
  }

  @ApiOperation({ summary: 'Download shared invoice as PDF — no auth required. Same token as the HTML share link.' })
  @ApiProduces('application/pdf')
  @ApiOkResponse({ description: 'PDF binary — application/pdf, Content-Disposition: attachment' })
  @ApiNotFoundResponse({ description: 'Invoice not found or token invalid' })
  @Public()
  @Get('invoices/:token/pdf')
  async invoicePdf(@Param('token') token: string, @Res() res: Response) {
    if (!UUID_RE.test(token)) throw new NotFoundException('Invoice not found.');

    // Fetch the public invoice data via the RPC (anon, no RLS bypass)
    const { data: pub, error } = await this.supabase.anon().rpc('public_invoice', { p_token: token });
    if (error || !pub) throw new NotFoundException('Invoice not found.');

    // Fetch the business's payment details (anon; businesses table is readable via anon key by design)
    const bizResult = await this.supabase.anon()
      .from('businesses')
      .select('name, name_ar, tax_number, commercial_register, phone, email, address, bank_name, bank_account_number, bank_iban, instapay_handle, wallet_number')
      .eq('id', pub.business_id)
      .maybeSingle();

    const biz = bizResult.data as any;

    const renderData: InvoiceRenderData = {
      invoice: {
        invoice_number: pub.invoice_number,
        status: pub.status,
        currency: pub.currency,
        issue_date: pub.issue_date,
        due_date: pub.due_date ?? null,
        subtotal: Number(pub.subtotal ?? 0),
        discount_amount: Number(pub.discount_amount ?? 0),
        vat_rate: Number(pub.vat_rate ?? 14),
        vat_amount: Number(pub.vat_amount ?? 0),
        total: Number(pub.total ?? 0),
        amount_paid: Number(pub.amount_paid ?? 0),
        notes: pub.notes ?? null,
      },
      customer: pub.customer ?? null,
      business: biz ?? { name: pub.business_name ?? 'Unknown Business' },
      items: Array.isArray(pub.items) ? pub.items : [],
    };

    const buf = await this.pdf.render(renderData);
    const filename = encodeURIComponent(pub.invoice_number ?? 'invoice') + '.pdf';
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(buf.length),
    });
    res.end(buf);
  }
}

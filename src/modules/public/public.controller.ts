import { Controller, Get, NotFoundException, Param, Req, Res } from '@nestjs/common';
import { ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { SupabaseService } from '../../supabase/supabase.service';
import { InvoicePdfService, InvoiceRenderData } from '../invoices/invoice-pdf.service';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * Accepts a real share token. `public_share_token` is generated as
 * encode(gen_random_bytes(18),'hex') — 36 hex chars, NO dashes — so a strict
 * UUID pattern (which requires dashes) rejected every genuine link and returned
 * 404 for all of them. This matches both the hex tokens and any legacy
 * dash-style UUID tokens.
 */
const TOKEN_RE = /^[0-9a-f]{24,64}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    private readonly notifications: NotificationsService,
  ) {}

  @ApiOperation({ summary: 'View a shared invoice by its public token — no auth required (used for WhatsApp links)' })
  @ApiOkResponse({ description: 'Customer-facing invoice fields (no internal pricing logic exposed)' })
  @ApiNotFoundResponse({ description: 'Invoice not found or token invalid' })
  @Public()
  @Get('invoices/:token')
  async invoice(@Param('token') token: string, @Req() req: Request) {
    if (!TOKEN_RE.test(token)) throw new NotFoundException('Invoice not found.');
    const { data, error } = await this.supabase.anon().rpc('public_invoice', { p_token: token });
    if (error || !data) throw new NotFoundException('Invoice not found.');

    // Live tracking: the customer just opened and viewed the invoice page.
    // Best-effort — a logging failure must never break the view.
    void this.track(token, 'viewed', req);
    if (data.business_id) {
      void this.notifications.notifyInvoiceViewed({
        businessId: data.business_id,
        invoiceNumber: data.invoice_number,
        customerName: data.customer?.name,
      });
    }
    return data;
  }

  @ApiOperation({ summary: '1×1 tracking pixel — embed in the WhatsApp/email message to log when the customer opens it' })
  @ApiProduces('image/gif')
  @Public()
  @Get('invoices/:token/pixel.gif')
  async pixel(@Param('token') token: string, @Req() req: Request, @Res() res: Response) {
    if (TOKEN_RE.test(token)) void this.track(token, 'link_opened', req);
    // Transparent 1×1 GIF.
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    res.set({ 'Content-Type': 'image/gif', 'Content-Length': String(gif.length), 'Cache-Control': 'no-store, no-cache, must-revalidate' });
    res.end(gif);
  }

  /** Fire-and-forget engagement logger for the public link (never throws). */
  private async track(token: string, type: 'link_opened' | 'viewed' | 'pdf_downloaded', req: Request) {
    try {
      const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || null;
      const ua = (req.headers['user-agent'] as string) ?? null;
      await this.supabase.anon().rpc('log_invoice_event', {
        p_token: token, p_type: type, p_channel: 'web', p_meta: null, p_ip: ip, p_ua: ua,
      });
    } catch {
      /* tracking is non-fatal */
    }
  }

  @ApiOperation({ summary: 'Download shared invoice as PDF — no auth required. Same token as the HTML share link.' })
  @ApiProduces('application/pdf')
  @ApiOkResponse({ description: 'PDF binary — application/pdf, Content-Disposition: attachment' })
  @ApiNotFoundResponse({ description: 'Invoice not found or token invalid' })
  @Public()
  @Get('invoices/:token/pdf')
  async invoicePdf(@Param('token') token: string, @Req() req: Request, @Res() res: Response) {
    if (!TOKEN_RE.test(token)) throw new NotFoundException('Invoice not found.');

    // Fetch the public invoice data via the RPC (anon, no RLS bypass)
    const { data: pub, error } = await this.supabase.anon().rpc('public_invoice', { p_token: token });
    if (error || !pub) throw new NotFoundException('Invoice not found.');

    // The RPC already embeds a customer-safe `business` object; prefer it and
    // only fall back to a lookup by id when an older RPC returned business_id.
    let biz: any = pub.business ?? null;
    if (!biz && pub.business_id) {
      const bizResult = await this.supabase.anon()
        .from('businesses')
        .select('name, name_ar, logo_url, tax_number, commercial_register, phone, email, address, bank_name, bank_account_number, bank_iban, instapay_handle, wallet_number')
        .eq('id', pub.business_id)
        .maybeSingle();
      biz = bizResult.data as any;
    }

    void this.track(token, 'pdf_downloaded', req);

    const renderData: InvoiceRenderData = {
      invoice: {
        invoice_number: pub.invoice_number,
        status: pub.status,
        currency: pub.currency,
        issue_date: pub.issue_date,
        due_date: pub.due_date ?? null,
        subtotal: Number(pub.subtotal ?? 0),
        discount_amount: Number(pub.discount_amount ?? pub.discount ?? 0),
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

import {
  Body, Controller, Delete, Get, NotFoundException, Optional, Param, ParseUUIDPipe, Patch, Post, Query, Req, Res, ServiceUnavailableException, UseGuards,
} from '@nestjs/common';
import { dbError } from '../../common/db/db-error';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { InvoicesService } from './invoices.service';
import { InvoicePdfService, InvoiceRenderData } from './invoice-pdf.service';
import { CreateInvoiceDto, ListInvoicesDto, RecordShareDto, RemindInvoiceDto, UpdateInvoiceDto } from './invoices.dto';
import { InvoiceWhatsAppService } from './invoice-whatsapp.service';
import type { BusinessRole } from '../../common/decorators/roles.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { SupabaseService } from '../../supabase/supabase.service';
import { loadEnv } from '../../config/env';

@ApiTags('invoices')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID). Required on business-scoped routes.', required: true })
@Controller('invoices')
@UseGuards(BusinessScopeGuard)
@Roles('viewer', 'sales')
export class InvoicesController {
  constructor(
    private readonly invoices: InvoicesService,
    private readonly pdf: InvoicePdfService,
    private readonly supabase: SupabaseService,
    @Optional() private readonly whatsapp?: InvoiceWhatsAppService,
  ) {}

  private wa(): InvoiceWhatsAppService {
    if (!this.whatsapp) throw new ServiceUnavailableException({ code: 'whatsapp_not_connected', fallback: 'wa_link', message: 'WhatsApp sending is not available.' });
    return this.whatsapp;
  }

  @ApiOperation({ summary: 'Payment reminder from the business\'s own WhatsApp number, through the Social Inbox (text in the 24 h window, else the approved template). Once per invoice per day.' })
  @Roles('accountant', 'sales')
  @Post(':id/remind')
  remind(@CurrentUser() user: AuthUser, @BusinessId() businessId: string, @Req() req: { businessRole: BusinessRole },
         @Param('id', ParseUUIDPipe) id: string, @Body() _dto: RemindInvoiceDto) {
    return this.wa().send(user.accessToken, user.id, businessId, id, 'reminder', { role: req.businessRole, actor: 'user' });
  }

  @ApiOperation({ summary: 'Send the invoice to the customer on WhatsApp through the Social Inbox (a draft is marked sent first). 409 whatsapp_not_connected → use the share link.' })
  @Roles('owner', 'admin', 'accountant')
  @Post(':id/send-whatsapp')
  async sendWhatsApp(@CurrentUser() user: AuthUser, @BusinessId() businessId: string, @Req() req: { businessRole: BusinessRole },
                     @Param('id', ParseUUIDPipe) id: string) {
    const wa = this.wa();
    // No WhatsApp → 409 BEFORE the draft is marked sent, so the web's share fallback starts from the real state.
    await wa.requireChannel(user.accessToken, businessId);
    await this.invoices.send(user.accessToken, user.id, businessId, id, '');
    return wa.send(user.accessToken, user.id, businessId, id, 'invoice', { role: req.businessRole, actor: 'user' });
  }

  @ApiOperation({ summary: 'List invoices with optional status / customer / date filters and pagination' })
  @ApiOkResponse({
    description: 'Paginated invoice list with nested customer and items',
    schema: {
      example: {
        data: [{
          id: 'uuid', invoice_number: 'INV-0001', status: 'sent', currency: 'EGP',
          issue_date: '2026-09-01', due_date: '2026-09-15', subtotal: 1000,
          discount_amount: 0, vat_rate: 14, vat_amount: 140, total: 1140, amount_paid: 0,
          notes: null, public_share_token: 'uuid', created_at: '...', updated_at: '...',
          customer: { id: 'uuid', code: 'CUST-0001', name: 'Acme', name_ar: null, phone: null, email: null, company: null },
          items: [{ id: 'uuid', description: 'Item', description_ar: null, quantity: 1, unit_price: 1000, line_total: 1000, position: 0 }],
        }],
        pagination: { total: 1, limit: 25, offset: 0 },
      },
    },
  })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Get()
  list(@CurrentUser() user: AuthUser, @BusinessId() businessId: string, @Query() query: ListInvoicesDto) {
    return this.invoices.list(user.accessToken, businessId, query);
  }

  @ApiOperation({ summary: 'Free-plan usage this month: { plan, limit, used, remaining, resets_at } (limit null = unlimited)' })
  @Get('quota')
  quota(@CurrentUser() user: AuthUser, @BusinessId() businessId: string) {
    return this.invoices.quota(user.accessToken, businessId);
  }

  @ApiOperation({ summary: 'Get a single invoice by ID with full customer and line-item detail' })
  @ApiOkResponse({ description: 'Full invoice record with nested customer and items' })
  @ApiNotFoundResponse({ description: 'Invoice not found' })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Get(':id')
  findOne(@CurrentUser() user: AuthUser, @BusinessId() businessId: string,
          @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.findOne(user.accessToken, businessId, id);
  }

  @ApiOperation({ summary: 'Download invoice as a branded PDF (Raqimo). Requires auth + X-Business-Id.' })
  @ApiProduces('application/pdf')
  @ApiOkResponse({ description: 'PDF binary — application/pdf, Content-Disposition: attachment' })
  @ApiNotFoundResponse({ description: 'Invoice not found' })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Get(':id/pdf')
  async downloadPdf(
    @CurrentUser() user: AuthUser,
    @BusinessId() businessId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Res() res: Response,
  ) {
    const data = await this.buildRenderData(user.accessToken, businessId, id);
    const buf = await this.pdf.render(data);
    const filename = encodeURIComponent(data.invoice.invoice_number) + '.pdf';
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(buf.length),
    });
    res.end(buf);
  }

  @ApiOperation({ summary: 'Create an invoice. Subtotal, VAT, and total are computed by Postgres triggers — do not send them.' })
  @ApiCreatedResponse({ description: 'Newly created invoice (full record, same shape as GET :id)' })
  @ApiBadRequestResponse({ description: 'Validation error, unknown customer, or free-plan limit reached' })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Roles('owner', 'admin', 'accountant')
  @Post()
  create(@CurrentUser() user: AuthUser, @BusinessId() businessId: string, @Body() dto: CreateInvoiceDto) {
    return this.invoices.create(user.accessToken, user.id, businessId, dto);
  }

  @ApiOperation({ summary: 'Update invoice header fields or replace all line items' })
  @ApiOkResponse({ description: 'Updated invoice (full record)' })
  @ApiNotFoundResponse({ description: 'Invoice not found' })
  @ApiBadRequestResponse({ description: 'Validation error' })
  @Roles('owner', 'admin', 'accountant')
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @BusinessId() businessId: string,
         @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateInvoiceDto) {
    return this.invoices.update(user.accessToken, user.id, businessId, id, dto);
  }

  @ApiOperation({ summary: 'Void an invoice (financial records are never deleted, only voided)' })
  @ApiOkResponse({ description: '{ id, status: "void" }' })
  @ApiNotFoundResponse({ description: 'Invoice not found' })
  @Roles('owner', 'admin', 'accountant')
  @Delete(':id')
  void(@CurrentUser() user: AuthUser, @BusinessId() businessId: string,
       @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.void(user.accessToken, user.id, businessId, id);
  }

  @ApiOperation({ summary: 'Generate or retrieve a public share link for a sent/paid invoice' })
  @ApiOkResponse({ description: '{ url, token, invoiceNumber, total, currency } — the public link (no auth required to view)' })
  @ApiBadRequestResponse({ description: 'Invoice is still a draft and cannot be shared' })
  @ApiNotFoundResponse({ description: 'Invoice not found' })
  @Roles('owner', 'admin', 'accountant')
  @Post(':id/share')
  share(@CurrentUser() user: AuthUser, @BusinessId() businessId: string,
        @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.shareLink(user.accessToken, businessId, id, loadEnv().APP_PUBLIC_URL);
  }

  @ApiOperation({ summary: 'Send a draft invoice: flips it to "sent", logs the event, and returns the share link. Idempotent.' })
  @ApiOkResponse({ description: '{ url, token, invoiceNumber, total, currency }' })
  @ApiBadRequestResponse({ description: 'Invoice is void' })
  @ApiNotFoundResponse({ description: 'Invoice not found' })
  @Roles('owner', 'admin', 'accountant')
  @Post(':id/send')
  send(@CurrentUser() user: AuthUser, @BusinessId() businessId: string,
       @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.send(user.accessToken, user.id, businessId, id, loadEnv().APP_PUBLIC_URL);
  }

  @ApiOperation({ summary: 'Record that the owner shared the invoice (WhatsApp, email…) — adds a "delivered" step to the timeline' })
  @Roles('owner', 'admin', 'accountant')
  @Post(':id/shared')
  recordShare(@CurrentUser() user: AuthUser, @BusinessId() businessId: string,
              @Param('id', ParseUUIDPipe) id: string, @Body() dto: RecordShareDto) {
    return this.invoices.recordShare(user.accessToken, user.id, businessId, id, dto.channel);
  }

  @ApiOperation({ summary: 'Live tracking timeline for an invoice (sent → delivered → opened → viewed → paid), newest first' })
  @ApiOkResponse({ description: '{ data: [{ id, type, channel, meta, created_at }] }' })
  @ApiNotFoundResponse({ description: 'Invoice not found' })
  @Get(':id/timeline')
  timeline(@CurrentUser() user: AuthUser, @BusinessId() businessId: string,
           @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.timeline(user.accessToken, businessId, id);
  }

  // ─── Shared render-data builder ───────────────────────────────────────────────

  async buildRenderData(token: string, businessId: string, invoiceId: string): Promise<InvoiceRenderData> {
    const db = this.supabase.forUser(token);

    const [invoiceResult, businessResult] = await Promise.all([
      db.from('invoices')
        .select(`
          invoice_number, status, currency, issue_date, due_date,
          subtotal, discount_amount, vat_rate, vat_amount, total, amount_paid, notes,
          customer:customers ( name, name_ar, code, phone, email, company, address, tax_number ),
          items:invoice_items ( description, description_ar, quantity, unit_price, line_total, position )
        `)
        .eq('business_id', businessId)
        .eq('id', invoiceId)
        .maybeSingle(),
      db.from('businesses')
        .select('name, name_ar, logo_url, tax_number, commercial_register, phone, email, address, bank_name, bank_account_number, bank_iban, instapay_handle, wallet_number')
        .eq('id', businessId)
        .maybeSingle(),
    ]);

    if (invoiceResult.error) throw dbError(invoiceResult.error);
    if (!invoiceResult.data) throw new NotFoundException('Invoice not found.');
    if (businessResult.error) throw dbError(businessResult.error);

    const inv = invoiceResult.data as any;
    const biz = businessResult.data as any;

    return {
      invoice: inv,
      customer: inv.customer ?? null,
      business: biz ?? { name: 'Unknown Business' },
      items: Array.isArray(inv.items) ? inv.items : [],
    };
  }
}

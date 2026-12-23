import { Body, Controller, Get, HttpCode, Logger, NotFoundException, ServiceUnavailableException, Param, Post, Req, Res } from '@nestjs/common';
import { ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { clientIp } from '../../common/guards/app-throttler.guard';
import { SupabaseService } from '../../supabase/supabase.service';
import { InvoicePdfService, InvoiceRenderData } from '../invoices/invoice-pdf.service';
import { NotificationsService } from '../notifications/notifications.service';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { loadEnv } from '../../config/env';
import { ClientErrorDto } from './client-error.dto';
import { runInBackground } from '../../common/background';

const jwks = createRemoteJWKSet(new URL(loadEnv().SUPABASE_JWKS_URL));

/**
 * A real share token is encode(gen_random_bytes(18),'hex') — 36 hex chars.
 * Legacy dash-style UUID tokens are still accepted.
 */
const TOKEN_RE = /^[0-9a-f]{24,64}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type PublicEvent = 'link_opened' | 'viewed' | 'pdf_downloaded';

/**
 * Unauthenticated invoice view for the link a business shares (WhatsApp,
 * email…). Served by a Postgres function that returns only customer-facing
 * fields — no internal ids, no bank account number, no cost prices.
 *
 * Tracking is real and de-duplicated in the database: the same visitor
 * refreshing within 10 minutes is not recorded twice, and the owner gets at
 * most one "viewed" notification per invoice per 6 hours. Rate limits keep a
 * leaked link from being used to flood the owner or the PDF renderer.
 */
@ApiTags('public')
@Controller('public')
export class PublicController {
  private readonly logger = new Logger(PublicController.name);

  constructor(
    private readonly supabase: SupabaseService,
    private readonly pdf: InvoicePdfService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * A screen crashed in the web app. One structured log line per report, next to
   * the API's own access log, so both are searched in one place. The web removes
   * personal data before sending; nothing here is stored or returned.
   */
  @ApiOperation({ summary: 'Report a crash in the web app (logged only, no personal data)' })
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(204)
  @Post('client-errors')
  clientError(@Body() dto: ClientErrorDto): void {
    // JSON.stringify escapes line breaks, so a report cannot forge other log lines.
    this.logger.error(JSON.stringify({
      event: 'client_error', source: dto.source, release: dto.release, path: dto.path, message: dto.message, stack: dto.stack ?? null,
    }));
  }

  private statsCache: { at: number; clients: number } | null = null;

  /**
   * Marketing counter for the landing page: number of confirmed Raqimo
   * accounts. Aggregate only, cached for 10 minutes per instance.
   * admin() is used because auth.users is not readable by clients; the SQL
   * function returns a single number and is executable by service_role only.
   */
  @ApiOperation({ summary: 'Public stats for the marketing site (aggregate client count)' })
  @ApiOkResponse({ description: '{ clients: number }' })
  @Public()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('stats')
  async stats(@Res({ passthrough: true }) res: Response) {
    const now = Date.now();
    if (!this.statsCache || now - this.statsCache.at > 10 * 60_000) {
      const { data, error } = await this.supabase.admin().rpc('public_client_count');
      if (error) {
        this.logger.warn('public_client_count failed');
        res.setHeader('Cache-Control', 'no-store');
        return { clients: null };
      }
      this.statsCache = { at: now, clients: Number(data) || 0 };
    }
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=600');
    return { clients: this.statsCache.clients };
  }

  @ApiOperation({ summary: 'View a shared invoice by its public token — no auth required' })
  @ApiOkResponse({ description: 'Customer-facing invoice fields' })
  @ApiNotFoundResponse({ description: 'Invoice not found, not yet sent, or void' })
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('invoices/:token')
  async invoice(@Param('token') token: string, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const data = await this.load(token);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    runInBackground('public.track', () => this.track(token, 'viewed', req));
    return data;
  }

  @ApiOperation({ summary: '1×1 tracking pixel — logs when the customer opens a message that embeds it' })
  @ApiProduces('image/gif')
  @Public()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Get('invoices/:token/pixel.gif')
  async pixel(@Param('token') token: string, @Req() req: Request, @Res() res: Response) {
    if (TOKEN_RE.test(token)) runInBackground('public.track', () => this.track(token, 'link_opened', req));
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    res.set({ 'Content-Type': 'image/gif', 'Content-Length': String(gif.length), 'Cache-Control': 'no-store, no-cache, must-revalidate' });
    res.end(gif);
  }

  @ApiOperation({ summary: 'Download a shared invoice as PDF — no auth required. Same token as the share link.' })
  @ApiProduces('application/pdf')
  @ApiOkResponse({ description: 'PDF binary' })
  @ApiNotFoundResponse({ description: 'Invoice not found or token invalid' })
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Get('invoices/:token/pdf')
  async invoicePdf(@Param('token') token: string, @Req() req: Request, @Res() res: Response) {
    const pub = await this.load(token);
    runInBackground('public.track', () => this.track(token, 'pdf_downloaded', req));

    const renderData: InvoiceRenderData = {
      invoice: {
        invoice_number: pub.invoice_number,
        status: pub.status,
        currency: pub.currency,
        issue_date: pub.issue_date,
        due_date: pub.due_date ?? null,
        subtotal: Number(pub.subtotal ?? 0),
        discount_amount: Number(pub.discount_amount ?? pub.discount ?? 0),
        vat_rate: Number(pub.vat_rate ?? 0),
        vat_amount: Number(pub.vat_amount ?? 0),
        total: Number(pub.total ?? 0),
        amount_paid: Number(pub.amount_paid ?? 0),
        notes: pub.notes ?? null,
      },
      customer: pub.customer ?? null,
      business: pub.business ?? { name: '' },
      items: Array.isArray(pub.items) ? pub.items : [],
    };

    const buf = await this.pdf.render(renderData);
    const filename = encodeURIComponent(pub.invoice_number ?? 'invoice') + '.pdf';
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(buf.length),
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  }

  private async load(token: string): Promise<any> {
    if (!TOKEN_RE.test(token)) throw new NotFoundException('This invoice link is not valid.');
    const { data, error } = await this.supabase.anon().rpc('public_invoice', { p_token: token });
    if (error) {
      // Our problem, not a bad link: telling the customer "invalid link" would make them doubt the business.
      this.logger.error(`public_invoice failed: ${error.message}`);
      throw new ServiceUnavailableException('The invoice could not be opened right now. Please try again in a moment.');
    }
    if (!data) throw new NotFoundException('This invoice link is not valid, or the invoice is no longer available.');
    return data;
  }

  /**
   * If the request carries a valid owner/staff session (the web app sends its
   * Supabase token when a business previews its own public link), return the
   * verified user id. Unauthenticated customer requests return null. The id is
   * handed to log_invoice_event as p_viewer_id, and the SECURITY DEFINER RPC
   * itself refuses to log a view for any member of the owning business — so the
   * owner's preview never becomes a bogus "the customer viewed it" row, and no
   * business data is read with the service role on this unauthenticated route
   * (audit S3). We only verify the JWT signature here; membership is decided
   * inside the RPC against the token's invoice.
   */
  private async verifiedViewerId(req: Request): Promise<string | null> {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) return null;
    try {
      const { payload } = await jwtVerify(header.slice(7).trim(), jwks, { audience: 'authenticated' });
      return typeof payload.sub === 'string' ? payload.sub : null;
    } catch {
      return null;
    }
  }

  /** Fire-and-forget engagement logger (never throws, never blocks the page). */
  private async track(token: string, type: PublicEvent, req: Request) {
    try {
      const ua = ((req.headers['user-agent'] as string) ?? '').slice(0, 300) || null;
      // Link-preview bots (WhatsApp, Telegram, Slack…) fetch the page when a
      // link is pasted — that is not the customer looking at the invoice.
      if (ua && /(WhatsApp|facebookexternalhit|TelegramBot|Slackbot|Twitterbot|Discordbot|LinkedInBot|Googlebot|bingbot)/i.test(ua)) {
        return;
      }
      // A logged-in owner/member previewing their own link → p_viewer_id lets the
      // RPC drop the event (owner_preview) instead of logging a fake customer
      // view. Customers send no token → null → the view is logged normally.
      const viewerId = await this.verifiedViewerId(req);
      const { data, error } = await this.supabase.anon().rpc('log_invoice_event', {
        p_token: token, p_type: type, p_channel: 'web', p_meta: null,
        p_ip: clientIp(req as any), p_ua: ua, p_viewer_id: viewerId,
      });
      if (error) {
        this.logger.warn(`log_invoice_event failed: ${error.message}`);
        return;
      }
      const res = data as { logged?: boolean; notify?: boolean; invoice_id?: string; owner_preview?: boolean } | null;
      if (res?.notify && res.invoice_id) {
        await this.notifications.notifyInvoiceViewedById(res.invoice_id);
      }
    } catch (err) {
      this.logger.warn(`tracking skipped: ${(err as Error).message}`);
    }
  }
}

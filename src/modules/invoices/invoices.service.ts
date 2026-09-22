import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CreateInvoiceDto, UpdateInvoiceDto, ListInvoicesDto } from './invoices.dto';
import { FREE_MONTHLY_LIMIT, monthlyWindowStart } from './free-limit';

/**
 * Invoices.
 *
 * Deliberately NOT computed here: subtotal, VAT, total, amount_paid, status
 * and invoice_number. All of those are derived by database triggers, so the
 * number a customer sees cannot be wrong because of a bug in this file, a
 * mistake in the Flutter client, or a language model. This service writes
 * inputs and reads back the truth.
 */
@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);
  constructor(
    private readonly supabase: SupabaseService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Server-authoritative "today" in the business's operating timezone
   * (Africa/Cairo). Returns YYYY-MM-DD. The client's clock is never trusted for
   * the issue date — a wrong device/browser clock is what put a same-day invoice
   * two weeks in the future.
   */
  private today(): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
  }

  /**
   * Resolve the issue date. A client may back-date a genuine past invoice, but
   * a future date is always a clock bug, so anything after today is clamped to
   * today. Missing/invalid input falls back to the server's today.
   */
  private resolveIssueDate(input?: string): string {
    const today = this.today();
    if (!input) return today;
    const d = input.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return today;
    return d > today ? today : d;
  }

  private readonly selection = `
    id, invoice_number, status, currency, issue_date, due_date,
    subtotal, discount_amount, vat_rate, vat_amount, total, amount_paid,
    notes, public_share_token, created_at, updated_at,
    customer:customers ( id, code, name, name_ar, phone, email, company ),
    items:invoice_items ( id, description, description_ar, quantity, unit_price, line_total, position )
  `;

  async list(token: string, businessId: string, query: ListInvoicesDto) {
    const db = this.supabase.forUser(token);
    const limit = query.limit ?? 25;
    const offset = query.offset ?? (query.page ? (query.page - 1) * limit : 0);

    let q = db
      .from('invoices')
      .select(this.selection, { count: 'exact' })
      .eq('business_id', businessId)
      .order('issue_date', { ascending: false })
      .range(offset, offset + limit - 1);

    if (query.status) q = q.eq('status', query.status);
    if (query.customerId) q = q.eq('customer_id', query.customerId);
    if (query.search) q = q.or(`invoice_number.ilike.%${query.search}%,notes.ilike.%${query.search}%`);
    if (query.from) q = q.gte('issue_date', query.from);
    if (query.to) q = q.lte('issue_date', query.to);

    const { data, error, count } = await q;
    if (error) throw new BadRequestException(error.message);
    return { data, pagination: { total: count ?? 0, limit, offset } };
  }

  async findOne(token: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db
      .from('invoices')
      .select(this.selection)
      .eq('business_id', businessId)
      .eq('id', id)
      .maybeSingle();

    if (error) throw new BadRequestException(error.message);
    if (!data) throw new NotFoundException('Invoice not found.');
    return data;
  }

  async create(token: string, userId: string, businessId: string, dto: CreateInvoiceDto) {
    const db = this.supabase.forUser(token);

    // Enforce free-plan limit: 10 invoices per rolling month, measured from the
    // business's join-date anniversary (matches the site's Free-plan copy). Read
    // via caller's JWT (RLS applies); the subscriptions table is public to any
    // member of the business.
    const { data: planRow } = await db
      .from('subscriptions')
      .select('plan')
      .eq('business_id', businessId)
      .maybeSingle();
    const plan = (planRow as any)?.plan ?? 'free';
    if (plan === 'free') {
      const { data: bizRow } = await db
        .from('businesses')
        .select('created_at')
        .eq('id', businessId)
        .maybeSingle();
      const joinedAt = (bizRow as any)?.created_at ?? new Date().toISOString();
      const windowStart = monthlyWindowStart(joinedAt, new Date().toISOString());
      const { count } = await db
        .from('invoices')
        .select('id', { count: 'exact', head: true })
        .eq('business_id', businessId)
        .neq('status', 'void')
        .gte('created_at', windowStart.toISOString());
      if ((count ?? 0) >= FREE_MONTHLY_LIMIT) {
        throw new ForbiddenException(
          `Free plan limit reached (${FREE_MONTHLY_LIMIT} invoices this month). It resets on your ` +
            'monthly renewal date — or upgrade to Pro for unlimited invoices.',
        );
      }
    }

    if (dto.customerId) {
      const { data: customer } = await db
        .from('customers').select('id').eq('id', dto.customerId).eq('business_id', businessId).maybeSingle();
      if (!customer) throw new BadRequestException('That customer does not belong to this business.');
    }

    // The header is written first so the numbering trigger can run, then the
    // items, whose trigger recalculates the money.
    const { data: invoice, error } = await db
      .from('invoices')
      .insert({
        business_id: businessId,
        customer_id: dto.customerId ?? null,
        // New invoices go live ('sent') by default so they have a shareable
        // public link immediately — a freshly created invoice sitting in 'draft'
        // with a dead link was the reported UX error. 'draft' is still available
        // as an explicit "save for later" by passing status: 'draft'.
        status: dto.status ?? 'sent',
        currency: dto.currency ?? 'EGP',
        issue_date: this.resolveIssueDate(dto.issueDate),
        due_date: dto.dueDate ?? null,
        discount_amount: dto.discountAmount ?? 0,
        vat_rate: dto.vatRate ?? 14,
        // subtotal/total are NOT NULL with no DB default; seed them to 0 so the
        // header inserts, then the invoice_items_recalc trigger fills the real
        // amounts once the line items below are inserted.
        subtotal: 0,
        total: 0,
        notes: dto.notes ?? null,
        created_by: userId,
      })
      .select('id')
      .single();

    if (error) throw new BadRequestException(error.message);

    const items = dto.items.map((item, index) => ({
      invoice_id: invoice.id,
      product_id: item.productId ?? null,
      description: item.description,
      description_ar: item.descriptionAr ?? null,
      quantity: item.quantity,
      unit_price: item.unitPrice,
      cost_price: item.costPrice ?? null,
      position: index,
    }));

    const { error: itemsError } = await db.from('invoice_items').insert(items);
    if (itemsError) {
      // Never leave a total-less invoice behind.
      await db.from('invoices').delete().eq('id', invoice.id);
      throw new BadRequestException(`Could not save invoice items: ${itemsError.message}`);
    }

    const created = await this.findOne(token, businessId, invoice.id);
    void this.audit(businessId, userId, 'invoice.create', 'invoice', invoice.id, {
      invoice_number: (created as any).invoice_number, total: (created as any).total,
    });
    // An invoice created live (not a draft) is effectively "sent" — start its
    // tracking timeline so the live customer preview has something from moment one.
    if ((created as any).status !== 'draft') {
      void this.logEvent(token, businessId, invoice.id, 'sent', 'manual');
    }
    void this.notifications.sendToUser(
      userId,
      {
        titleEn: 'Invoice created 🧾',
        titleAr: 'تم إنشاء فاتورة 🧾',
        bodyEn: `${(created as any).invoice_number} for ${(created as any).total} ${(created as any).currency} is ready to share.`,
        bodyAr: `الفاتورة ${(created as any).invoice_number} بقيمة ${(created as any).total} ${(created as any).currency} جاهزة للمشاركة.`,
      },
      { type: 'invoice_created', invoice_number: (created as any).invoice_number },
      businessId,
    );
    return created;
  }

  /**
   * Log an invoice tracking event on behalf of the owner (RLS: the caller must
   * be a member of the business). Best-effort — never breaks the request.
   */
  private async logEvent(
    token: string,
    businessId: string,
    invoiceId: string,
    type: 'sent' | 'delivered' | 'link_opened' | 'viewed' | 'pdf_downloaded' | 'paid',
    channel: 'whatsapp' | 'email' | 'sms' | 'web' | 'manual' | 'system' = 'system',
  ) {
    try {
      await this.supabase.forUser(token).from('invoice_events').insert({
        business_id: businessId, invoice_id: invoiceId, type, channel,
      });
    } catch (err) {
      this.logger.warn(`invoice_event ${type} skipped: ${(err as Error).message}`);
    }
  }

  async update(token: string, businessId: string, id: string, dto: UpdateInvoiceDto) {
    const db = this.supabase.forUser(token);
    await this.findOne(token, businessId, id);

    const patch: Record<string, unknown> = {};
    if (dto.customerId !== undefined) patch.customer_id = dto.customerId;
    if (dto.status !== undefined) patch.status = dto.status;
    if (dto.issueDate !== undefined) patch.issue_date = dto.issueDate;
    if (dto.dueDate !== undefined) patch.due_date = dto.dueDate;
    if (dto.discountAmount !== undefined) patch.discount_amount = dto.discountAmount;
    if (dto.vatRate !== undefined) patch.vat_rate = dto.vatRate;
    if (dto.notes !== undefined) patch.notes = dto.notes;

    if (Object.keys(patch).length) {
      const { error } = await db.from('invoices').update(patch).eq('id', id);
      if (error) throw new BadRequestException(error.message);
    }

    if (dto.items) {
      const { error: delError } = await db.from('invoice_items').delete().eq('invoice_id', id);
      if (delError) throw new BadRequestException(delError.message);

      const rows = dto.items.map((item, index) => ({
        invoice_id: id,
        product_id: item.productId ?? null,
        description: item.description,
        description_ar: item.descriptionAr ?? null,
        quantity: item.quantity,
        unit_price: item.unitPrice,
        cost_price: item.costPrice ?? null,
        position: index,
      }));
      const { error: insError } = await db.from('invoice_items').insert(rows);
      if (insError) throw new BadRequestException(insError.message);
    } else if (Object.keys(patch).length) {
      // Discount or VAT may have moved; ask the database to re-derive.
      await db.rpc('recalc_invoice', { p_invoice_id: id });
    }

    return this.findOne(token, businessId, id);
  }

  /** Invoices are voided, not deleted — a financial record must stay auditable. */
  async void(token: string, userId: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const invoice = await this.findOne(token, businessId, id);
    const { error } = await db.from('invoices').update({ status: 'void' }).eq('id', id);
    if (error) throw new BadRequestException(error.message);
    void this.audit(businessId, userId, 'invoice.void', 'invoice', id);
    void this.notifications.sendToUser(
      userId,
      {
        titleEn: 'Invoice voided',
        titleAr: 'تم إلغاء الفاتورة',
        bodyEn: `Invoice ${(invoice as any).invoice_number} was voided.`,
        bodyAr: `تم إلغاء الفاتورة ${(invoice as any).invoice_number}.`,
      },
      { type: 'invoice_voided', invoice_number: (invoice as any).invoice_number },
      businessId,
    );
    return { id, status: 'void' };
  }

  private async audit(businessId: string, userId: string | null, action: string, entityType: string, entityId: string, details?: Record<string, unknown>) {
    // Audit logging is best-effort and MUST never break (or crash) the request.
    // It needs the service-role key; when that isn't configured (or the insert
    // fails) we log a warning and move on rather than throwing — these calls are
    // fire-and-forget (`void this.audit(...)`), so an unhandled rejection here
    // would otherwise take down the whole process.
    try {
      await this.supabase.admin().from('audit_logs').insert({
        business_id: businessId, user_id: userId, action, entity_type: entityType,
        entity_id: entityId, details: details ?? null,
      });
    } catch (err) {
      this.logger.warn(`audit ${action} skipped: ${(err as Error).message}`);
    }
  }

  async shareLink(token: string, businessId: string, id: string, publicBaseUrl: string) {
    const invoice = await this.findOne(token, businessId, id);
    if (invoice.status === 'draft') {
      throw new BadRequestException('Send the invoice before sharing it — drafts have no public link.');
    }
    if (invoice.status === 'void') {
      throw new BadRequestException('This invoice is void and cannot be shared.');
    }
    return {
      url: `${publicBaseUrl.replace(/\/$/, '')}/i/${invoice.public_share_token}`,
      token: invoice.public_share_token,
      invoiceNumber: invoice.invoice_number,
      total: invoice.total,
      currency: invoice.currency,
    };
  }

  /**
   * Move a draft to 'sent', record the 'sent' event, and return the share link.
   * Idempotent: an already-sent invoice just returns its link again.
   */
  async send(token: string, userId: string, businessId: string, id: string, publicBaseUrl: string) {
    const db = this.supabase.forUser(token);
    const invoice = await this.findOne(token, businessId, id);
    if (invoice.status === 'void') {
      throw new BadRequestException('This invoice is void and cannot be sent.');
    }
    if (invoice.status === 'draft') {
      const { error } = await db.from('invoices').update({ status: 'sent' }).eq('id', id);
      if (error) throw new BadRequestException(error.message);
      void this.audit(businessId, userId, 'invoice.send', 'invoice', id);
      void this.logEvent(token, businessId, id, 'sent', 'manual');
    }
    return this.shareLink(token, businessId, id, publicBaseUrl);
  }

  /**
   * The live activity timeline for the "customer web invoice preview": every
   * tracked event (sent → delivered → opened → viewed → paid) newest first.
   * The web app subscribes to invoice_events via Supabase Realtime for live
   * updates; this endpoint is the initial load.
   */
  async timeline(token: string, businessId: string, id: string) {
    await this.findOne(token, businessId, id); // 404s if not this business's invoice
    const { data, error } = await this.supabase
      .forUser(token)
      .from('invoice_events')
      .select('id, type, channel, meta, created_at')
      .eq('business_id', businessId)
      .eq('invoice_id', id)
      .order('created_at', { ascending: false });
    if (error) throw new BadRequestException(error.message);
    return { data: data ?? [] };
  }
}

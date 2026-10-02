import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditService } from '../../common/audit/audit.service';
import { dbError, ilikeAny, searchTerm } from '../../common/db/db-error';
import { businessToday } from '../../common/time/business-date';
import { CreateInvoiceDto, InvoiceItemDto, UpdateInvoiceDto, ListInvoicesDto } from './invoices.dto';

export interface InvoiceQuota {
  plan: string;
  limit: number | null;
  used: number;
  remaining: number | null;
  window_start: string;
  resets_at: string;
}

/**
 * Invoices.
 *
 * Deliberately NOT computed here: subtotal, VAT, total, amount_paid, status
 * and invoice_number. Those are derived by database triggers, and the
 * invoice lifecycle (what may change once paid, voiding, the free-plan limit)
 * is enforced by the `invoices_guard` trigger — so the API, the AI agent and a
 * direct PostgREST call with the public anon key all obey the same rules.
 * This service validates intent, writes inputs, and reads back the truth.
 */
@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);
  constructor(
    private readonly supabase: SupabaseService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Resolve the issue date. A client may back-date a genuine past invoice, but
   * a future date is always a device-clock bug, so anything after the
   * business's today (Africa/Cairo) is clamped to today.
   */
  private resolveIssueDate(input?: string): string {
    const today = businessToday();
    if (!input) return today;
    const d = input.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return today;
    return d > today ? today : d;
  }

  private readonly selection = `
    id, invoice_number, status, currency, issue_date, due_date,
    subtotal, discount_amount, vat_rate, vat_amount, total, amount_paid, paid_at,
    notes, public_share_token, created_at, updated_at,
    customer:customers ( id, code, name, name_ar, phone, email, company ),
    items:invoice_items ( id, product_id, description, description_ar, quantity, unit_price, line_total, position )
  `;

  /** Adds derived, read-only conveniences every client needs. */
  private present<T extends Record<string, any>>(inv: T) {
    const total = Number(inv.total ?? 0);
    const paid = Number(inv.amount_paid ?? 0);
    const items = Array.isArray(inv.items)
      ? [...inv.items].sort((a: any, b: any) => (a.position ?? 0) - (b.position ?? 0))
      : inv.items;
    return {
      ...inv,
      items,
      balance_due: Number(Math.max(total - paid, 0).toFixed(2)),
      // What the owner may still do with it — the same rules the DB enforces.
      can_edit_items: inv.status !== 'void' && paid === 0,
      can_void: inv.status !== 'void' && paid === 0,
      can_record_payment: !['void', 'draft', 'paid'].includes(inv.status),
    };
  }

  async list(token: string, businessId: string, query: ListInvoicesDto) {
    const db = this.supabase.forUser(token);
    const limit = query.limit ?? 25;
    const offset = query.offset ?? (query.page ? (query.page - 1) * limit : 0);

    let q = db
      .from('invoices')
      .select(this.selection, { count: 'exact' })
      .eq('business_id', businessId)
      .order('issue_date', { ascending: false })
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (query.status === 'open') q = q.in('status', ['sent', 'partial', 'overdue']);
    else if (query.status) q = q.eq('status', query.status);
    if (query.customerId) q = q.eq('customer_id', query.customerId);
    const term = searchTerm(query.search);
    if (term) q = q.or(ilikeAny(['invoice_number', 'notes'], term));
    if (query.from) q = q.gte('issue_date', query.from);
    if (query.to) q = q.lte('issue_date', query.to);

    const { data, error, count } = await q;
    if (error) throw dbError(error);
    return {
      data: (data ?? []).map((i: any) => this.present(i)),
      pagination: { total: count ?? 0, limit, offset },
    };
  }

  async findOne(token: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db
      .from('invoices')
      .select(this.selection)
      .eq('business_id', businessId)
      .eq('id', id)
      .maybeSingle();

    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Invoice not found.');
    return this.present(data as any);
  }

  /** Free-plan usage for the current monthly window (drives the UI meter). */
  async quota(token: string, businessId: string): Promise<InvoiceQuota> {
    const { data, error } = await this.supabase.forUser(token).rpc('invoice_quota', { p_business_id: businessId });
    if (error) throw dbError(error);
    return data as InvoiceQuota;
  }

  private itemsPayload(items: InvoiceItemDto[]) {
    return items.map((item) => ({
      product_id: item.productId ?? null,
      description: item.description.trim(),
      description_ar: item.descriptionAr?.trim() || null,
      quantity: item.quantity,
      unit_price: item.unitPrice,
      cost_price: item.costPrice ?? null,
    }));
  }

  async create(token: string, userId: string, businessId: string, dto: CreateInvoiceDto) {
    const db = this.supabase.forUser(token);

    // Friendly, specific message before the database backstop fires.
    const quota = await this.quota(token, businessId);
    if (quota.limit !== null && (quota.remaining ?? 0) <= 0) {
      throw new ForbiddenException({
        message:
          `You've used all ${quota.limit} invoices included in the Free plan this month. ` +
          `Your allowance resets on ${String(quota.resets_at).slice(0, 10)} — or upgrade to Pro for unlimited invoices.`,
        error: 'free_plan_limit',
      });
    }

    if (dto.dueDate && dto.issueDate && dto.dueDate.slice(0, 10) < dto.issueDate.slice(0, 10)) {
      throw new BadRequestException('The due date cannot be before the issue date.');
    }

    const { data: invoiceId, error } = await db.rpc('api_create_invoice', {
      p_business_id: businessId,
      p_invoice: {
        customer_id: dto.customerId ?? null,
        // New invoices go live ('sent') by default so they have a shareable link
        // immediately. 'draft' is the explicit "save for later".
        status: dto.status ?? 'sent',
        currency: dto.currency ?? null, // null → the business's default currency
        issue_date: this.resolveIssueDate(dto.issueDate),
        due_date: dto.dueDate?.slice(0, 10) ?? null,
        discount_amount: dto.discountAmount ?? 0,
        vat_rate: dto.vatRate ?? null, // null → the business's default VAT rate
        notes: dto.notes ?? null,
      },
      p_items: this.itemsPayload(dto.items),
    });
    if (error) throw dbError(error, 'We could not save this invoice. Please check the details and try again.');

    const created = await this.findOne(token, businessId, invoiceId as string);
    this.audit.record({
      businessId, userId, action: 'invoice.create', entity: 'invoices', entityId: created.id,
      details: { invoice_number: created.invoice_number, total: created.total, currency: created.currency, status: created.status },
    });
    if (created.status !== 'draft') {
      void this.logEvent(token, businessId, created.id, 'sent', 'manual');
    }
    void this.notifications.sendToUser(
      userId,
      {
        titleEn: 'Invoice created',
        titleAr: 'تم إنشاء الفاتورة',
        bodyEn: `${created.invoice_number} for ${created.total} ${created.currency} is ready to share.`,
        bodyAr: `الفاتورة ${created.invoice_number} بقيمة ${created.total} ${created.currency} جاهزة للمشاركة.`,
      },
      { type: 'invoice_created', invoice_number: created.invoice_number, invoice_id: created.id },
      businessId,
    );
    return created;
  }

  /**
   * Log an owner-side tracking event (RLS: the caller must be a writer of the
   * business). Best-effort — never breaks the request.
   */
  private async logEvent(
    token: string,
    businessId: string,
    invoiceId: string,
    type: 'sent' | 'delivered',
    channel: 'whatsapp' | 'email' | 'sms' | 'web' | 'manual' | 'system' = 'system',
  ) {
    const { error } = await this.supabase.forUser(token).from('invoice_events').insert({
      business_id: businessId, invoice_id: invoiceId, type, channel,
    });
    if (error) this.logger.warn(`invoice_event ${type} skipped: ${error.message}`);
  }

  /** Records that the owner shared the invoice through a channel (WhatsApp, email…). */
  async recordShare(token: string, userId: string, businessId: string, id: string,
                    channel: 'whatsapp' | 'email' | 'sms' | 'web' | 'manual') {
    const invoice = await this.findOne(token, businessId, id);
    if (invoice.status === 'draft' || invoice.status === 'void') {
      throw new BadRequestException('Only sent invoices can be shared.');
    }
    await this.logEvent(token, businessId, id, 'delivered', channel);
    this.audit.record({ businessId, userId, action: 'invoice.share', entity: 'invoices', entityId: id, details: { channel } });
    return { id, channel, recorded: true };
  }

  async update(token: string, userId: string, businessId: string, id: string, dto: UpdateInvoiceDto) {
    const db = this.supabase.forUser(token);
    const current = await this.findOne(token, businessId, id);

    // Void invoices are permanently frozen. Editing any field (other than
    // transitioning TO void, which is idempotent below) is not allowed.
    if (current.status === 'void' && dto.status !== 'void') {
      throw new BadRequestException({
        message: 'This invoice is void and cannot be edited.',
        error: 'invoice_void',
      });
    }

    // Status has exactly two manual transitions, each with its own endpoint
    // semantics. Everything else (partial/paid/overdue) is derived.
    if (dto.status !== undefined && dto.status !== current.status) {
      if (dto.status === 'void') return this.void(token, userId, businessId, id);
      if (dto.status === 'sent' && current.status === 'draft') {
        await this.send(token, userId, businessId, id, '');
      } else {
        throw new BadRequestException({
          message:
            dto.status === 'paid'
              ? 'To mark an invoice as paid, record the payment — the status updates automatically.'
              : 'Invoice status updates automatically from payments and due dates.',
          error: 'invoice_status_managed',
        });
      }
    }

    const patch: Record<string, unknown> = {};
    if (dto.customerId !== undefined) patch.customer_id = dto.customerId;
    if (dto.issueDate !== undefined) patch.issue_date = this.resolveIssueDate(dto.issueDate);
    if (dto.dueDate !== undefined) patch.due_date = dto.dueDate ? dto.dueDate.slice(0, 10) : null;
    if (dto.discountAmount !== undefined) patch.discount_amount = dto.discountAmount;
    if (dto.vatRate !== undefined) patch.vat_rate = dto.vatRate;
    if (dto.notes !== undefined) patch.notes = dto.notes;

    const issue = (patch.issue_date as string) ?? current.issue_date;
    const due = patch.due_date !== undefined ? (patch.due_date as string | null) : current.due_date;
    if (due && issue && due < issue) throw new BadRequestException('The due date cannot be before the issue date.');

    if (Object.keys(patch).length) {
      const { error } = await db.from('invoices').update(patch).eq('id', id).eq('business_id', businessId);
      if (error) throw dbError(error);
    }

    if (dto.items) {
      if (!dto.items.length) throw new BadRequestException('An invoice needs at least one item.');
      const { error } = await db.rpc('api_replace_invoice_items', {
        p_invoice_id: id,
        p_items: this.itemsPayload(dto.items),
      });
      if (error) throw dbError(error);
    }

    const updated = await this.findOne(token, businessId, id);
    this.audit.record({
      businessId, userId, action: 'invoice.update', entity: 'invoices', entityId: id,
      details: { fields: Object.keys(patch), items_replaced: !!dto.items, total: updated.total },
    });
    return updated;
  }

  /**
   * Invoices are voided, never deleted — a financial record must stay
   * auditable. An invoice with recorded payments cannot be voided until those
   * payments are removed (otherwise the money would still count as income).
   */
  async void(token: string, userId: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const invoice = await this.findOne(token, businessId, id);
    if (invoice.status === 'void') return { id, status: 'void' };
    if (Number(invoice.amount_paid) > 0) {
      throw new BadRequestException({
        message: 'This invoice has recorded payments. Remove the payments first, then void it.',
        error: 'invoice_has_payments',
      });
    }
    const { error } = await db.from('invoices').update({ status: 'void' }).eq('id', id).eq('business_id', businessId);
    if (error) throw dbError(error);
    this.audit.record({
      businessId, userId, action: 'invoice.void', entity: 'invoices', entityId: id,
      details: { invoice_number: invoice.invoice_number, total: invoice.total },
    });
    return { id, status: 'void' };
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
      balanceDue: invoice.balance_due,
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
      if (!invoice.items?.length || Number(invoice.total) <= 0) {
        throw new BadRequestException('Add at least one priced item before sending this invoice.');
      }
      const { error } = await db.from('invoices').update({ status: 'sent' }).eq('id', id).eq('business_id', businessId);
      if (error) throw dbError(error);
      this.audit.record({ businessId, userId, action: 'invoice.send', entity: 'invoices', entityId: id });
      await this.logEvent(token, businessId, id, 'sent', 'manual');
    }
    if (!publicBaseUrl) return this.findOne(token, businessId, id);
    return this.shareLink(token, businessId, id, publicBaseUrl);
  }

  /**
   * The live activity timeline (sent → delivered → opened → viewed → paid),
   * newest first. Web subscribes to invoice_events via Supabase Realtime for
   * live updates; this endpoint is the initial load and the mobile source.
   */
  async timeline(token: string, businessId: string, id: string) {
    await this.findOne(token, businessId, id); // 404s if not this business's invoice
    const { data, error } = await this.supabase
      .forUser(token)
      .from('invoice_events')
      .select('id, type, channel, created_at')
      .eq('business_id', businessId)
      .eq('invoice_id', id)
      .order('created_at', { ascending: false })
      .limit(200);
    if (error) throw dbError(error);
    // IP and user agent stay server-side; the owner sees what happened, when.
    return { data: InvoicesService.mapTimeline(data ?? []) };
  }

  /**
   * Map raw invoice_events → the client-facing timeline (contract C):
   *   sent(<-sent) · delivered(<-delivered) · viewed(<-link_opened+viewed merged)
   *   · downloaded(<-pdf_downloaded) · paid(<-paid)
   * Repeated events of a kind collapse into one entry carrying meta.view_count
   * and the latest timestamp. Any unmapped type (e.g. an owner preview) is
   * dropped, so an owner's own preview can never appear here.
   */
  private static mapTimeline(rows: Array<{ type: string; created_at: string }>) {
    const MAP: Record<string, { type: string; en: string; ar: string }> = {
      sent:           { type: 'sent',       en: 'Sent',       ar: 'تم الإرسال' },
      delivered:      { type: 'delivered',  en: 'Delivered',  ar: 'تم التسليم' },
      link_opened:    { type: 'viewed',     en: 'Viewed',     ar: 'تمت المشاهدة' },
      viewed:         { type: 'viewed',     en: 'Viewed',     ar: 'تمت المشاهدة' },
      pdf_downloaded: { type: 'downloaded', en: 'Downloaded', ar: 'تم التنزيل' },
      paid:           { type: 'paid',       en: 'Paid',       ar: 'تم الدفع' },
    };
    const agg = new Map<string, { type: string; label_en: string; label_ar: string; at: string; view_count: number }>();
    for (const r of rows) {
      const m = MAP[r.type];
      if (!m) continue; // unmapped (owner preview / unknown) never surfaces
      const existing = agg.get(m.type);
      if (!existing) {
        agg.set(m.type, { type: m.type, label_en: m.en, label_ar: m.ar, at: r.created_at, view_count: 1 });
      } else {
        existing.view_count += 1;
        if (r.created_at > existing.at) existing.at = r.created_at; // keep the latest
      }
    }
    return [...agg.values()]
      .map((e) => ({ type: e.type, label_en: e.label_en, label_ar: e.label_ar, at: e.at, meta: { view_count: e.view_count } }))
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)); // newest first
  }
}

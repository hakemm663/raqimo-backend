import { BadRequestException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PaymentLinksService } from '../billing/payment-links.service';
import { AutomationService } from '../lifecycle/automation.service';
import { SupabaseService } from '../../supabase/supabase.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditService } from '../../common/audit/audit.service';
import { dbError, searchTerm } from '../../common/db/db-error';
import { businessToday } from '../../common/time/business-date';
import {
  CreateExpenseDto, CreatePaymentDto, ListExpensesDto, ListPaymentsDto, PayInvoiceDto,
  UpdateExpenseDto, UpdatePaymentDto,
} from './payments.dto';
import { runInBackground } from '../../common/background';

/**
 * Money in (payments) and money out (expenses).
 *
 * The invoice's amount_paid and status are recomputed by a database trigger
 * whenever a payment changes, and the `payments_guard` trigger enforces the
 * rules (same business, invoice currency, no overpayment, no payments on
 * void/draft invoices) under a row lock — so concurrent requests from web,
 * mobile and the AI cannot overpay an invoice. The checks below exist to give
 * clear messages; the database is the backstop.
 */
@Injectable()
export class PaymentsService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  private readonly log = new Logger('Payments');

  private resolve<T>(cls: new (...a: any[]) => T): T | null {
    try { return this.moduleRef?.get(cls, { strict: false }) ?? null; } catch { return null; }
  }

  /**
   * Paymob TEST checkout link for an invoice (or a deal's open invoice). In-process entry point for the
   * AI agent's send_payment_link tool; the REST route is POST /payments/links. Creates the link only.
   */
  async createPaymentLink(token: string, userId: string, businessId: string, opts: { invoiceId?: string; dealId?: string }) {
    const links = this.resolve(PaymentLinksService);
    if (!links) throw new ServiceUnavailableException('Card payment links are not available on this server.');
    return links.create(token, userId, businessId, opts);
  }

  /** Invoice fully paid → A6's event chain (deal won → project → onboarding). Fire-and-forget; the jobs sweep is the backstop. */
  private invoiceSettled(businessId: string, invoiceId: string, userId: string) {
    const chain = this.resolve(AutomationService);
    if (!chain) return;
    void Promise.resolve(chain.onInvoicePaid(businessId, invoiceId, { source: 'manual', actorUserId: userId }))
      .catch((e: unknown) => this.log.warn(`onInvoicePaid failed: ${e instanceof Error ? e.name : 'error'}`));
  }

  private async businessCurrency(db: ReturnType<SupabaseService['forUser']>, businessId: string): Promise<string> {
    const { data } = await db.from('businesses').select('default_currency').eq('id', businessId).maybeSingle();
    return (data as any)?.default_currency ?? 'EGP';
  }

  private async openInvoice(db: ReturnType<SupabaseService['forUser']>, businessId: string, invoiceId: string) {
    const { data: inv, error } = await db.from('invoices')
      .select('id, invoice_number, total, amount_paid, status, currency, business_id')
      .eq('id', invoiceId).eq('business_id', businessId).maybeSingle();
    if (error) throw dbError(error);
    if (!inv) throw new NotFoundException('Invoice not found.');
    if (inv.status === 'void')  throw new BadRequestException({ message: 'Cannot record a payment against a voided invoice.',  error: 'payment_on_void_invoice' });
    if (inv.status === 'draft') throw new BadRequestException({ message: 'Send the invoice before recording a payment.',         error: 'payment_on_draft_invoice' });
    const outstanding = Number((Number(inv.total) - Number(inv.amount_paid)).toFixed(2));
    if (outstanding <= 0) throw new BadRequestException('This invoice is already fully paid.');
    return { inv, outstanding };
  }

  private assertNotFuture(paidAt?: string) {
    if (paidAt && paidAt.slice(0, 10) > businessToday()) {
      throw new BadRequestException('The payment date cannot be in the future.');
    }
  }

  /**
   * Mark an invoice paid (fully or partially) from the invoice screen.
   * Records HOW it was paid, and when it's partial + a remainder date is given,
   * schedules the outstanding balance as an installment so it can be reminded
   * and marked overdue.
   */
  async payInvoice(token: string, userId: string, businessId: string, invoiceId: string, dto: PayInvoiceDto) {
    const db = this.supabase.forUser(token);
    const { inv, outstanding } = await this.openInvoice(db, businessId, invoiceId);
    this.assertNotFuture(dto.paidAt);

    if (dto.amount > outstanding + 0.005) {
      throw new BadRequestException({
        message: `That is more than the invoice still owes. Outstanding is ${outstanding.toFixed(2)} ${inv.currency}.`,
        error: 'overpayment',
      });
    }
    if (dto.currency && dto.currency !== inv.currency) {
      throw new BadRequestException({
        message: `This invoice is in ${inv.currency}. Record the payment in ${inv.currency}.`,
        error: 'payment_currency_mismatch',
      });
    }
    if (dto.remainderDueDate && dto.remainderDueDate.slice(0, 10) < businessToday()) {
      throw new BadRequestException('The date for the remaining balance must be today or later.');
    }

    const { data: payment, error } = await db.from('payments').insert({
      business_id: businessId,
      invoice_id: invoiceId,
      amount: dto.amount,
      currency: inv.currency,
      method: dto.method ?? 'cash',
      reference: dto.reference ?? null,
      paid_at: dto.paidAt ?? new Date().toISOString(),
      created_by: userId,
    }).select('*').single();
    if (error) throw dbError(error);

    const remaining = Number((outstanding - dto.amount).toFixed(2));
    let installment: any = null;
    if (remaining > 0 && dto.remainderDueDate) {
      const { count } = await db.from('invoice_installments')
        .select('id', { count: 'exact', head: true }).eq('invoice_id', invoiceId);
      const { data: sched, error: schedErr } = await db.from('invoice_installments').insert({
        business_id: businessId,
        invoice_id: invoiceId,
        seq: (count ?? 0) + 1,
        due_date: dto.remainderDueDate.slice(0, 10),
        amount: remaining,
        note: dto.remainderNote ?? null,
      }).select('*').maybeSingle();
      if (schedErr) throw dbError(schedErr);
      installment = sched;
    }

    // Settled → close any open installments for this invoice.
    if (remaining <= 0) {
      this.invoiceSettled(businessId, invoiceId, userId);
      await db.from('invoice_installments')
        .update({ status: 'paid', paid_payment_id: payment.id })
        .eq('invoice_id', invoiceId).in('status', ['pending', 'overdue']);
    }

    // Re-read the invoice so the caller gets the trigger-computed status/paid.
    const { data: updated } = await db.from('invoices')
      .select('id, invoice_number, total, amount_paid, status, currency').eq('id', invoiceId).maybeSingle();

    this.audit.record({
      businessId, userId, action: 'payment.create', entity: 'payments', entityId: payment.id,
      details: { invoice_number: inv.invoice_number, amount: dto.amount, method: payment.method },
    });
    runInBackground('payments.notice', () => this.notifications.notifyPaymentReceived({
      businessOwnerId: userId,
      businessId,
      invoiceNumber: inv.invoice_number,
      amount: dto.amount,
      currency: inv.currency,
      invoiceId,
    }));

    return {
      payment,
      invoice: updated ? { ...updated, balance_due: Number(Math.max(Number(updated.total) - Number(updated.amount_paid), 0).toFixed(2)) } : null,
      remainder: installment,
    };
  }

  /** Scheduled remainders for an invoice (or the whole business), soonest first. */
  async listInstallments(token: string, businessId: string, invoiceId?: string) {
    const db = this.supabase.forUser(token);
    let q = db.from('invoice_installments')
      .select('*, invoice:invoices(invoice_number, total, amount_paid, status, currency)')
      .eq('business_id', businessId).order('due_date', { ascending: true });
    if (invoiceId) q = q.eq('invoice_id', invoiceId);
    const { data, error } = await q;
    if (error) throw dbError(error);
    return { data: data ?? [] };
  }

  async listPayments(token: string, businessId: string, q: ListPaymentsDto) {
    const db = this.supabase.forUser(token);
    const limit = q.limit ?? 50, offset = q.offset ?? 0;
    let query = db.from('payments')
      .select('*, invoice:invoices(invoice_number, total, status, customer:customers(name))', { count: 'exact' })
      .eq('business_id', businessId).order('paid_at', { ascending: false })
      .range(offset, offset + limit - 1);
    if (q.invoiceId) query = query.eq('invoice_id', q.invoiceId);
    if (q.from) query = query.gte('paid_at', q.from);
    if (q.to) query = query.lte('paid_at', `${q.to.slice(0, 10)}T23:59:59.999Z`);
    const { data, error, count } = await query;
    if (error) throw dbError(error);
    return { data, pagination: { total: count ?? 0, limit, offset } };
  }

  /**
   * Record a payment. With an invoice id it is the same as payInvoice (without
   * scheduling); without one it records money received that is not tied to an
   * invoice (e.g. a deposit).
   */
  async createPayment(token: string, userId: string, businessId: string, dto: CreatePaymentDto) {
    if (dto.invoiceId) {
      const res = await this.payInvoice(token, userId, businessId, dto.invoiceId, {
        amount: dto.amount, method: dto.method, currency: dto.currency, reference: dto.reference, paidAt: dto.paidAt,
      });
      return res.payment;
    }
    this.assertNotFuture(dto.paidAt);
    const db = this.supabase.forUser(token);
    const { data, error } = await db.from('payments').insert({
      business_id: businessId,
      invoice_id: null,
      amount: dto.amount,
      currency: dto.currency ?? (await this.businessCurrency(db, businessId)),
      method: dto.method ?? 'cash',
      reference: dto.reference ?? null,
      paid_at: dto.paidAt ?? new Date().toISOString(),
      created_by: userId,
    }).select('*').single();
    if (error) throw dbError(error);
    this.audit.record({ businessId, userId, action: 'payment.create', entity: 'payments', entityId: data.id, details: { amount: dto.amount } });
    return data;
  }

  async updatePayment(token: string, userId: string, businessId: string, id: string, dto: UpdatePaymentDto) {
    const db = this.supabase.forUser(token);
    this.assertNotFuture(dto.paidAt);
    const patch: Record<string, unknown> = {};
    if (dto.amount    !== undefined) patch.amount    = dto.amount;
    if (dto.method    !== undefined) patch.method    = dto.method;
    if (dto.reference !== undefined) patch.reference = dto.reference;
    if (dto.paidAt    !== undefined) patch.paid_at   = dto.paidAt;
    if (!Object.keys(patch).length) throw new BadRequestException('No fields to update.');

    // amount_paid/status are re-derived by the payments trigger; the guard
    // rejects an amount that would overpay the invoice.
    const { data, error } = await db.from('payments').update(patch)
      .eq('business_id', businessId).eq('id', id).select('*').maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Payment not found.');
    this.audit.record({ businessId, userId, action: 'payment.update', entity: 'payments', entityId: id, details: { fields: Object.keys(patch) } });
    return data;
  }

  /** Removing a payment (a correction or a refund) re-opens the invoice balance. */
  async deletePayment(token: string, userId: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db.from('payments').delete()
      .eq('business_id', businessId).eq('id', id).select('id, amount, invoice_id').maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Payment not found.');
    this.audit.record({ businessId, userId, action: 'payment.delete', entity: 'payments', entityId: id, details: { amount: data.amount, invoice_id: data.invoice_id } });
    return { id, deleted: true };
  }

  // ─── Expenses ────────────────────────────────────────────────────────

  async listExpenses(token: string, businessId: string, q: ListExpensesDto) {
    const db = this.supabase.forUser(token);
    const limit = q.limit ?? 50, offset = q.offset ?? (q.page ? (q.page - 1) * limit : 0);
    let query = db.from('expenses').select('*', { count: 'exact' })
      .eq('business_id', businessId)
      .order('spent_at', { ascending: false })
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);
    if (q.category) query = query.eq('category', q.category);
    if (q.unusual === 'true') query = query.not('unusual', 'is', null);
    if (q.unusual === 'false') query = query.is('unusual', null);
    const term = searchTerm(q.search);
    if (term) query = query.or(`description.ilike.*${term}*,category.ilike.*${term}*`);
    if (q.from) query = query.gte('spent_at', q.from);
    if (q.to) query = query.lte('spent_at', q.to);
    const { data, error, count } = await query;
    if (error) throw dbError(error);
    return { data, pagination: { total: count ?? 0, limit, offset } };
  }

  /** Categories this business has used, most used first — for pickers/filters. */
  async expenseCategories(token: string, businessId: string) {
    const { data, error } = await this.supabase.forUser(token)
      .from('expenses').select('category').eq('business_id', businessId).limit(2000);
    if (error) throw dbError(error);
    const counts = new Map<string, number>();
    for (const r of data ?? []) counts.set((r as any).category, (counts.get((r as any).category) ?? 0) + 1);
    return { data: [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([category, uses]) => ({ category, uses })) };
  }

  async createExpense(token: string, userId: string, businessId: string, dto: CreateExpenseDto) {
    const db = this.supabase.forUser(token);
    if (dto.spentAt && dto.spentAt.slice(0, 10) > businessToday()) {
      throw new BadRequestException('The expense date cannot be in the future.');
    }
    const { data, error } = await db.from('expenses').insert({
      business_id: businessId,
      category: dto.category?.trim() || 'other',
      description: dto.description?.trim() || null,
      amount: dto.amount,
      currency: dto.currency ?? (await this.businessCurrency(db, businessId)),
      spent_at: dto.spentAt?.slice(0, 10) ?? businessToday(),
      receipt_url: dto.receiptUrl ?? null,
      created_by: userId,
    }).select('*').single();
    if (error) throw dbError(error);
    this.audit.record({ businessId, userId, action: 'expense.create', entity: 'expenses', entityId: data.id, details: { amount: data.amount, category: data.category } });
    return data;
  }

  async updateExpense(token: string, userId: string, businessId: string, id: string, dto: UpdateExpenseDto) {
    const db = this.supabase.forUser(token);
    if (dto.spentAt && dto.spentAt.slice(0, 10) > businessToday()) {
      throw new BadRequestException('The expense date cannot be in the future.');
    }
    const patch: Record<string, unknown> = {};
    if (dto.category    !== undefined) patch.category    = dto.category.trim() || 'other';
    if (dto.description !== undefined) patch.description = dto.description?.trim() || null;
    if (dto.amount      !== undefined) patch.amount      = dto.amount;
    if (dto.spentAt     !== undefined) patch.spent_at    = dto.spentAt.slice(0, 10);
    if (dto.receiptUrl  !== undefined) patch.receipt_url = dto.receiptUrl;
    if (!Object.keys(patch).length) throw new BadRequestException('No fields to update.');

    const { data, error } = await db.from('expenses').update(patch)
      .eq('business_id', businessId).eq('id', id).select('*').maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Expense not found.');
    this.audit.record({ businessId, userId, action: 'expense.update', entity: 'expenses', entityId: id, details: { fields: Object.keys(patch) } });
    return data;
  }

  async deleteExpense(token: string, userId: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db.from('expenses').delete()
      .eq('business_id', businessId).eq('id', id).select('id, amount, category').maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Expense not found.');
    this.audit.record({ businessId, userId, action: 'expense.delete', entity: 'expenses', entityId: id, details: { amount: data.amount, category: data.category } });
    return { id, deleted: true };
  }
}

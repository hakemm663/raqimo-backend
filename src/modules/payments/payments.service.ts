import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CreateExpenseDto, CreatePaymentDto, ListExpensesDto, ListPaymentsDto, PayInvoiceDto, UpdateExpenseDto, UpdatePaymentDto } from './payments.dto';

@Injectable()
export class PaymentsService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Mark an invoice paid (fully or partially) from the invoice screen.
   * Records HOW it was paid, and when it's partial + a remainder date is given,
   * schedules the outstanding balance as an installment so it can be reminded
   * and marked overdue. Money math (amount_paid, status) stays in the DB trigger.
   */
  async payInvoice(token: string, userId: string, businessId: string, invoiceId: string, dto: PayInvoiceDto) {
    const db = this.supabase.forUser(token);
    const { data: inv } = await db.from('invoices')
      .select('id, invoice_number, total, amount_paid, status, currency, business_id')
      .eq('id', invoiceId).eq('business_id', businessId).maybeSingle();
    if (!inv) throw new NotFoundException('Invoice not found.');
    if (inv.status === 'void') throw new BadRequestException('Cannot record a payment against a voided invoice.');
    if (inv.status === 'draft') throw new BadRequestException('Send the invoice before recording a payment.');

    const outstanding = Number(inv.total) - Number(inv.amount_paid);
    if (outstanding <= 0.001) throw new BadRequestException('This invoice is already fully paid.');
    if (dto.amount > outstanding + 0.001) {
      throw new BadRequestException(`That is more than the invoice still owes. Outstanding is ${outstanding.toFixed(2)}.`);
    }

    const { data: payment, error } = await db.from('payments').insert({
      business_id: businessId,
      invoice_id: invoiceId,
      amount: dto.amount,
      currency: dto.currency ?? inv.currency ?? 'EGP',
      method: dto.method ?? 'cash',
      reference: dto.reference ?? null,
      paid_at: dto.paidAt ?? new Date().toISOString(),
      created_by: userId,
    }).select('*').single();
    if (error) throw new BadRequestException(error.message);

    const remaining = outstanding - dto.amount;
    let installment: any = null;
    if (remaining > 0.001 && dto.remainderDueDate) {
      const { count } = await db.from('invoice_installments')
        .select('id', { count: 'exact', head: true }).eq('invoice_id', invoiceId);
      const { data: sched } = await db.from('invoice_installments').insert({
        business_id: businessId,
        invoice_id: invoiceId,
        seq: (count ?? 0) + 1,
        due_date: dto.remainderDueDate.slice(0, 10),
        amount: Number(remaining.toFixed(2)),
        note: dto.remainderNote ?? null,
      }).select('*').maybeSingle();
      installment = sched;
    }

    // Re-read the invoice so the caller gets the trigger-computed status/paid.
    const { data: updated } = await db.from('invoices')
      .select('id, invoice_number, total, amount_paid, status, currency').eq('id', invoiceId).maybeSingle();

    // Notify the owner (best-effort).
    void this.notifications.notifyPaymentReceived({
      businessOwnerId: userId,
      invoiceNumber: inv.invoice_number,
      amount: dto.amount,
      currency: dto.currency ?? inv.currency ?? 'EGP',
    });

    return { payment, invoice: updated, remainder: installment };
  }

  /** Scheduled remainders for an invoice (or the whole business), soonest first. */
  async listInstallments(token: string, businessId: string, invoiceId?: string) {
    const db = this.supabase.forUser(token);
    let q = db.from('invoice_installments')
      .select('*, invoice:invoices(invoice_number, total, amount_paid, status)')
      .eq('business_id', businessId).order('due_date', { ascending: true });
    if (invoiceId) q = q.eq('invoice_id', invoiceId);
    const { data, error } = await q;
    if (error) throw new BadRequestException(error.message);
    return { data: data ?? [] };
  }

  async listPayments(token: string, businessId: string, q: ListPaymentsDto) {
    const db = this.supabase.forUser(token);
    const limit = q.limit ?? 50, offset = q.offset ?? 0;
    let query = db.from('payments')
      .select('*, invoice:invoices(invoice_number, total)', { count: 'exact' })
      .eq('business_id', businessId).order('paid_at', { ascending: false })
      .range(offset, offset + limit - 1);
    if (q.invoiceId) query = query.eq('invoice_id', q.invoiceId);
    if (q.from) query = query.gte('paid_at', q.from);
    if (q.to) query = query.lte('paid_at', q.to);
    const { data, error, count } = await query;
    if (error) throw new BadRequestException(error.message);
    return { data, pagination: { total: count ?? 0, limit, offset } };
  }

  /**
   * Recording a payment does not update the invoice here — a database trigger
   * recomputes amount_paid and the status. That keeps a payment recorded from
   * Flutter, from web, or by a webhook all behaving identically.
   */
  async createPayment(token: string, userId: string, businessId: string, dto: CreatePaymentDto) {
    const db = this.supabase.forUser(token);

    if (dto.invoiceId) {
      const { data: inv } = await db.from('invoices')
        .select('id, total, amount_paid, status')
        .eq('id', dto.invoiceId).eq('business_id', businessId).maybeSingle();
      if (!inv) throw new BadRequestException('That invoice does not belong to this business.');
      if (inv.status === 'void') throw new BadRequestException('Cannot record a payment against a voided invoice.');

      const remaining = Number(inv.total) - Number(inv.amount_paid);
      if (dto.amount > remaining + 0.001) {
        throw new BadRequestException(
          `That is more than the invoice still owes. Outstanding is ${remaining.toFixed(2)}.`,
        );
      }
    }

    const { data, error } = await db.from('payments').insert({
      business_id: businessId,
      invoice_id: dto.invoiceId ?? null,
      amount: dto.amount,
      currency: dto.currency ?? 'EGP',
      method: dto.method ?? 'cash',
      reference: dto.reference ?? null,
      paid_at: dto.paidAt ?? new Date().toISOString(),
      created_by: userId,
    }).select('*').single();
    if (error) throw new BadRequestException(error.message);
    return data;
  }

  async updatePayment(token: string, businessId: string, id: string, dto: UpdatePaymentDto) {
    const db = this.supabase.forUser(token);
    const patch: Record<string, unknown> = {};
    if (dto.amount   !== undefined) patch.amount    = dto.amount;
    if (dto.method   !== undefined) patch.method    = dto.method;
    if (dto.reference !== undefined) patch.reference = dto.reference;
    if (dto.paidAt   !== undefined) patch.paid_at   = dto.paidAt;
    if (!Object.keys(patch).length) throw new BadRequestException('No fields to update.');

    const { data, error } = await db.from('payments').update(patch)
      .eq('business_id', businessId).eq('id', id).select('*').maybeSingle();
    if (error) throw new BadRequestException(error.message);
    if (!data) throw new NotFoundException('Payment not found.');
    // If amount changed, trigger recalculation of the related invoice.
    if (dto.amount !== undefined && data.invoice_id) {
      await db.rpc('recalc_invoice', { p_invoice_id: data.invoice_id });
    }
    return data;
  }

  async deletePayment(token: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const { error } = await db.from('payments').delete().eq('business_id', businessId).eq('id', id);
    if (error) throw new BadRequestException(error.message);
    return { id, deleted: true };
  }

  async listExpenses(token: string, businessId: string, q: ListExpensesDto) {
    const db = this.supabase.forUser(token);
    const limit = q.limit ?? 50, offset = q.offset ?? (q.page ? (q.page - 1) * limit : 0);
    let query = db.from('expenses').select('*', { count: 'exact' })
      .eq('business_id', businessId).order('spent_at', { ascending: false })
      .range(offset, offset + limit - 1);
    if (q.category) query = query.eq('category', q.category);
    if (q.search) query = query.ilike('description', `%${q.search}%`);
    if (q.from) query = query.gte('spent_at', q.from);
    if (q.to) query = query.lte('spent_at', q.to);
    const { data, error, count } = await query;
    if (error) throw new BadRequestException(error.message);
    return { data, pagination: { total: count ?? 0, limit, offset } };
  }

  async createExpense(token: string, userId: string, businessId: string, dto: CreateExpenseDto) {
    const db = this.supabase.forUser(token);
    const { data, error } = await db.from('expenses').insert({
      business_id: businessId,
      category: dto.category ?? 'other',
      description: dto.description ?? null,
      amount: dto.amount,
      currency: dto.currency ?? 'EGP',
      spent_at: dto.spentAt ?? new Date().toISOString().slice(0, 10),
      receipt_url: dto.receiptUrl ?? null,
      created_by: userId,
    }).select('*').single();
    if (error) throw new BadRequestException(error.message);
    return data;
  }

  async updateExpense(token: string, businessId: string, id: string, dto: UpdateExpenseDto) {
    const db = this.supabase.forUser(token);
    const patch: Record<string, unknown> = {};
    if (dto.category    !== undefined) patch.category    = dto.category;
    if (dto.description !== undefined) patch.description = dto.description;
    if (dto.amount      !== undefined) patch.amount      = dto.amount;
    if (dto.spentAt     !== undefined) patch.spent_at    = dto.spentAt;
    if (dto.receiptUrl  !== undefined) patch.receipt_url = dto.receiptUrl;
    if (!Object.keys(patch).length) throw new BadRequestException('No fields to update.');

    const { data, error } = await db.from('expenses').update(patch)
      .eq('business_id', businessId).eq('id', id).select('*').maybeSingle();
    if (error) throw new BadRequestException(error.message);
    if (!data) throw new NotFoundException('Expense not found.');
    return data;
  }

  async deleteExpense(token: string, businessId: string, id: string) {
    const db = this.supabase.forUser(token);
    const { error } = await db.from('expenses').delete().eq('business_id', businessId).eq('id', id);
    if (error) throw new BadRequestException(error.message);
    return { id, deleted: true };
  }
}

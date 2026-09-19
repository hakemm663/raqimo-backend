import { Injectable, Logger } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * Scheduled maintenance. Runs with NO authenticated user, so — like the Paymob
 * webhook — it is allowed to use admin(). Triggered by an external scheduler
 * (Supabase cron / GitHub Actions / Railway cron) hitting POST /jobs/run-daily
 * with the shared CRON_SECRET.
 */
@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);
  constructor(
    private readonly supabase: SupabaseService,
    private readonly notifications: NotificationsService,
  ) {}

  async runDaily() {
    const admin = this.supabase.admin();

    // 1. Flip pending installments whose due date has passed → overdue.
    const { data: marked } = await admin.rpc('mark_overdue_installments');
    const overdueInstallmentsMarked = Number(marked ?? 0);

    // 2. Remind owners of installments due within the next 2 days.
    const today = new Date().toISOString().slice(0, 10);
    const soon = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
    const { data: dueInst } = await admin
      .from('invoice_installments')
      .select('business_id, amount, due_date, invoice:invoices(invoice_number, currency)')
      .eq('status', 'pending').gte('due_date', today).lte('due_date', soon);

    let remindersSent = 0;
    for (const it of (dueInst ?? []) as any[]) {
      const owner = await this.notifications.ownerOf(it.business_id);
      if (!owner) continue;
      await this.notifications.notifyInstallmentDue({
        userId: owner, businessId: it.business_id,
        invoiceNumber: it.invoice?.invoice_number ?? '', amount: Number(it.amount),
        currency: it.invoice?.currency ?? 'EGP', dueDate: it.due_date,
      });
      remindersSent++;
    }

    // 3. Alert owners about overdue invoices.
    const { data: overdue } = await admin
      .from('invoices')
      .select('business_id, invoice_number, total, amount_paid, currency, customer:customers(name)')
      .eq('status', 'overdue');

    let overdueAlertsSent = 0;
    for (const inv of (overdue ?? []) as any[]) {
      const owner = await this.notifications.ownerOf(inv.business_id);
      if (!owner) continue;
      await this.notifications.notifyInvoiceOverdue({
        businessOwnerId: owner, invoiceNumber: inv.invoice_number,
        customerName: inv.customer?.name ?? 'Customer',
        amountDue: Number(inv.total) - Number(inv.amount_paid), currency: inv.currency,
      });
      overdueAlertsSent++;
    }

    const result = { overdueInstallmentsMarked, remindersSent, overdueAlertsSent };
    this.logger.log(`Daily job: ${JSON.stringify(result)}`);
    return result;
  }
}

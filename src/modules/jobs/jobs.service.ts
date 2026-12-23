import { Injectable, Logger, Optional } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { NotificationsService } from '../notifications/notifications.service';
import { addDays, businessToday } from '../../common/time/business-date';
import { reportError } from '../../config/error-reporter';
import { InvoiceRemindersService } from '../invoices/invoice-reminders.service';
import { MetaConnectService } from '../social/meta-connect.service';
import { PlanNoticeService } from '../billing/plan-notice.service';
import { LifecycleService } from '../lifecycle/lifecycle.service';
import { AutomationService } from '../lifecycle/automation.service';

/**
 * Daily maintenance. Runs with NO authenticated user, so — like the Paymob
 * webhook — it is allowed to use admin(). Triggered by Vercel Cron (see
 * vercel.json) or any scheduler hitting /jobs/run-daily with CRON_SECRET.
 *
 * Idempotent: running it twice in a day flips nothing new and sends nothing
 * new (owners are told once when an invoice BECOMES overdue, and once per
 * week while it stays overdue).
 */
@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);
  constructor(
    private readonly supabase: SupabaseService,
    private readonly notifications: NotificationsService,
    private readonly meta: MetaConnectService,
    private readonly reminders: InvoiceRemindersService,
    private readonly lifecycle: LifecycleService,
    @Optional() private readonly automation?: AutomationService,
    @Optional() private readonly planNotice?: PlanNoticeService,
  ) {}

  /** Lifecycle emails only; `businessId` limits the run to one business. */
  runLifecycle(businessId?: string) {
    return this.lifecycle.runAll({ businessId });
  }

  async runDaily() {
    try {
      const daily = await this.runDailyInner();
      // Safety net: if the five-minute schedule ever stops, plan notices, welcome emails and
      // scheduled posts are a day late instead of never. Both are idempotent.
      const events = await this.runEvents().catch(() => null);
      return { ...daily, events };
    } catch (err) {
      // The daily job runs with no user watching; surface the failure through
      // the error-reporting sink so a silent cron outage becomes visible.
      reportError('jobs.runDaily', err);
      throw err;
    }
  }

  /**
   * Frequent sweep (every few minutes, 24/7): pushes any notification the
   * database wrote that hasn't reached devices yet — e.g. an event written
   * outside the API, or a push that missed the post-request flush.
   */
  async runEvents() {
    try {
      const pushed = await this.notifications.pushPending(500);
      // Scheduled Facebook / Instagram posts whose time has come.
      const published = await this.meta.publishDue(20).catch((e) => { reportError('jobs.publishDue', e); return 0; });
      // Customers waiting longer than the inbox SLA: alert the assignee (or managers) once.
      const { data: slaAlerts, error: slaErr } = await this.supabase.admin().rpc('social_sla_sweep');
      if (slaErr) reportError('jobs.slaSweep', slaErr);
      const pushedSla = slaAlerts ? await this.notifications.pushPending(500) : 0;
      // New trials get their welcome email within minutes of signing up.
      const welcomes = await this.lifecycle.sendWelcomes().catch((e) => { reportError('jobs.welcome', e); return 0; });
      // A plan that changed outside checkout (or whose receipt was missed): tell the owner once.
      const planNotices = this.planNotice ? await this.planNotice.sweep().catch((e) => { reportError('jobs.planNotice', e); return 0; }) : 0;
      // Event chain backstop: won deals / paid invoices / fit leads a hook missed (idempotent).
      const automation = this.automation ? await this.automation.sweep().catch((e) => { reportError('jobs.automation', e); return null; }) : null;
      return { pushed: pushed + pushedSla, published, slaAlerts: slaAlerts ?? 0, welcomes, planNotices, automation, at: new Date().toISOString() };
    } catch (err) {
      reportError('jobs.runEvents', err);
      throw err;
    }
  }

  private async runDailyInner() {
    const admin = this.supabase.admin();
    const today = businessToday();

    // 1. Open invoices past their due date → overdue (returns only the ones
    //    that changed, so each owner is told exactly once).
    const { data: flipped, error: flipErr } = await admin.rpc('mark_overdue_invoices');
    if (flipErr) {
      this.logger.error(`mark_overdue_invoices failed: ${flipErr.message}`);
      reportError('jobs.runDaily.mark_overdue_invoices', flipErr);
    }
    const newlyOverdue = (flipped ?? []) as Array<{
      invoice_id: string; business_id: string; invoice_number: string;
      outstanding: number; currency: string; customer_name: string | null;
    }>;
    for (const inv of newlyOverdue) {
      const owner = await this.notifications.ownerOf(inv.business_id);
      if (!owner) continue;
      await this.notifications.notifyInvoiceOverdue({
        businessOwnerId: owner, businessId: inv.business_id, invoiceNumber: inv.invoice_number,
        customerName: inv.customer_name ?? 'A customer', amountDue: Number(inv.outstanding), currency: inv.currency,
      });
    }

    // 2. Installments past due → overdue.
    const { data: marked } = await admin.rpc('mark_overdue_installments');
    const overdueInstallmentsMarked = Number(marked ?? 0);

    // 3. Remind owners of installments due within the next 2 days.
    const soon = addDays(today, 2);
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

    // 4. Weekly nudge (Mondays, Cairo time) for invoices that stay overdue.
    let weeklyOverdueDigests = 0;
    const weekday = new Date(`${today}T12:00:00Z`).getUTCDay();
    if (weekday === 1) {
      const { data: overdue } = await admin
        .from('invoices')
        .select('business_id, total, amount_paid, currency')
        .eq('status', 'overdue');
      const byBusiness = new Map<string, { count: number; amount: number; currency: string }>();
      for (const inv of (overdue ?? []) as any[]) {
        const cur = byBusiness.get(inv.business_id) ?? { count: 0, amount: 0, currency: inv.currency };
        cur.count += 1;
        cur.amount += Number(inv.total) - Number(inv.amount_paid);
        byBusiness.set(inv.business_id, cur);
      }
      for (const [businessId, agg] of byBusiness) {
        const owner = await this.notifications.ownerOf(businessId);
        if (!owner) continue;
        await this.notifications.sendToUser(owner, {
          titleEn: 'Money waiting to be collected',
          titleAr: 'مبالغ متأخرة في انتظار التحصيل',
          bodyEn: `${agg.count} overdue invoice(s) — ${agg.amount.toFixed(2)} ${agg.currency} still unpaid. A friendly reminder usually helps.`,
          bodyAr: `${agg.count} فاتورة متأخرة — ${agg.amount.toFixed(2)} ${agg.currency} لم تُدفع بعد. تذكير ودّي غالبًا ما يساعد.`,
        }, { type: 'overdue_digest' }, businessId);
        weeklyOverdueDigests++;
      }
    }

    // 5. Expire stale AI proposals.
    await admin.rpc('expire_ai_tool_calls');

    // 6. Business OS digest: today's tasks and follow-ups per person, stuck
    //    deliveries and unanswered leave per manager (rows written in SQL).
    const { data: digest, error: digestErr } = await admin.rpc('os_daily_digest');
    if (digestErr) {
      this.logger.error(`os_daily_digest failed: ${digestErr.message}`);
      reportError('jobs.runDaily.os_daily_digest', digestErr);
    }
    // 7. Meta channels: probe each token, flag broken ones, warn 7 days before expiry.
    const channels = await this.meta.checkChannels().catch((e) => { reportError('jobs.checkChannels', e); return null; });
    // 8. Ad spend per campaign (last 3 days) for CPL / ROAS in marketing_attribution.
    const adSpend = await this.meta.syncAdSpend().catch((e) => { reportError('jobs.syncAdSpend', e); return null; });
    // 9a. Recurring invoices due today (before reminders and digests read invoices).
    // Rent and other regular costs: record what is due, remind what is coming.
    const { data: regularCosts, error: costErr } = await admin.rpc('expense_recurring_run', { p_limit: 1000 });
    if (costErr) reportError('jobs.runDaily.expense_recurring_run', costErr);
    const { data: recurring, error: recErr } = await admin.rpc('invoice_recurring_run', { p_limit: 500 });
    if (recErr) reportError('jobs.runDaily.invoice_recurring_run', recErr);
    // 9b. Payment reminders to customers (email / WhatsApp template), per business settings.
    const paymentReminders = await this.reminders.run().catch((e) => { reportError('jobs.paymentReminders', e); return null; });
    // 9. CRM: stale deals (14 days), follow-ups overdue 2+ days → managers, lead score recency.
    const { data: crm, error: crmErr } = await admin.rpc('crm_daily_sweep');
    if (crmErr) reportError('jobs.runDaily.crm_daily_sweep', crmErr);
    // 9c. Proposals: expire lapsed ones, warn before they lapse (bell rows in SQL).
    const { data: proposals, error: propErr } = await admin.rpc('proposals_daily_sweep');
    if (propErr) reportError('jobs.runDaily.proposals_daily_sweep', propErr);
    // 9d. Pharmacy batches: alert 30/7/0 days before expiry and the day after.
    const { data: batches, error: batchErr } = await admin.rpc('batches_expiry_sweep');
    if (batchErr) reportError('jobs.runDaily.batches_expiry_sweep', batchErr);
    // 10. Trial management: mark ended trials, then the owner emails
    //     (trial ended, daily countdown) — see LifecycleService.
    let trialsExpired = 0;
    let lifecycle: Awaited<ReturnType<LifecycleService['runAll']>> | null = null;
    try {
      const { data: expired } = await admin
        .from('subscriptions')
        .update({ status: 'past_due' })
        .eq('plan', 'trial')
        .eq('status', 'trialing')
        .lt('current_period_end', new Date().toISOString())
        .select('business_id');
      trialsExpired = (expired ?? []).length;
      lifecycle = await this.lifecycle.runAll();
    } catch (e) { reportError('jobs.trialManagement', e); }

    const pushed = await this.notifications.pushPending(500);

    const result = {
      date: today,
      channels,
      adSpend,
      crm: crm ?? null,
      proposals: proposals ?? null,
      batches: batches ?? null,
      recurringInvoices: recurring ?? null,
      regularCosts: regularCosts ?? null,
      paymentReminders,
      invoicesMarkedOverdue: newlyOverdue.length,
      overdueInstallmentsMarked,
      remindersSent,
      weeklyOverdueDigests,
      osDigest: digest ?? null,
      trialsExpired,
      lifecycle,
      pushed,
    };
    this.logger.log(`Daily job: ${JSON.stringify(result)}`);
    return result;
  }
}


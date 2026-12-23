import { Injectable } from '@nestjs/common';
import { SupabaseService } from '../../../supabase/supabase.service';
import { addDays, businessToday } from '../../../common/time/business-date';
import { money } from './audit-copy';

/** What needs the owner today. No model: the numbers come straight from Postgres. */
@Injectable()
export class AlertsService {
  constructor(private readonly supabase: SupabaseService) {}

  /**
   * Proactively surface alerts the owner should act on now.
   * No AI model call — 100% Postgres data so it's free, fast, and always accurate.
   */
  async alerts(token: string, businessId: string) {
    const db = this.supabase.forUser(token);
    const today = businessToday();
    const in14Days = addDays(today, 14);

    const [
      { data: overdue },
      { data: dueSoon },
      { data: summary },
      { data: biz },
    ] = await Promise.all([
      // Overdue invoices
      db.from('invoices')
        .select('id, invoice_number, total, amount_paid, due_date, customer:customers(name, phone)')
        .eq('business_id', businessId).eq('status', 'overdue')
        .order('due_date', { ascending: true }).limit(10),

      // Invoices due within 14 days (not yet overdue)
      db.from('invoices')
        .select('id, invoice_number, total, amount_paid, due_date, customer:customers(name, phone)')
        .eq('business_id', businessId).in('status', ['sent', 'partial'])
        .gte('due_date', today).lte('due_date', in14Days)
        .order('due_date', { ascending: true }).limit(10),

      // Business summary for cash flow alert
      db.rpc('business_summary', { p_business_id: businessId, p_from: addDays(today, -30), p_to: today }),

      db.from('businesses').select('default_currency').eq('id', businessId).maybeSingle(),
    ]);

    const cur = ((biz as any)?.default_currency as string) ?? 'EGP';
    const alerts: Array<{
      type: string;
      severity: 'high' | 'medium' | 'low';
      title: string;
      titleAr: string;
      body: string;
      bodyAr: string;
      data?: Record<string, unknown>;
    }> = [];

    // Overdue invoices
    const overdueInvoices = overdue ?? [];
    if (overdueInvoices.length) {
      const totalOverdue = overdueInvoices.reduce(
        (s: number, i: any) => s + (Number(i.total) - Number(i.amount_paid)), 0,
      );
      alerts.push({
        type: 'overdue_invoices',
        severity: 'high',
        title: `${overdueInvoices.length} Overdue Invoice${overdueInvoices.length > 1 ? 's' : ''}`,
        titleAr: `${overdueInvoices.length} فاتورة متأخرة`,
        body: `You have ${overdueInvoices.length} overdue invoice(s) with ${money(totalOverdue, cur)} still unpaid. A friendly reminder usually helps.`,
        bodyAr: `لديك ${overdueInvoices.length} فاتورة متأخرة، والمتبقي ${money(totalOverdue, cur)}. تذكير ودّي غالبًا ما يساعد.`,
        data: {
          count: overdueInvoices.length,
          total: Number(totalOverdue.toFixed(2)),
          currency: cur,
          invoices: overdueInvoices.map((i: any) => ({
            id: i.id,
            number: i.invoice_number,
            outstanding: Number((Number(i.total) - Number(i.amount_paid)).toFixed(2)),
            dueDate: i.due_date,
            customer: (i.customer as any)?.name ?? null,
            phone: (i.customer as any)?.phone ?? null,
          })),
        },
      });
    }

    // Due soon
    const dueSoonInvoices = dueSoon ?? [];
    if (dueSoonInvoices.length) {
      alerts.push({
        type: 'due_soon',
        severity: 'medium',
        title: `${dueSoonInvoices.length} Invoice${dueSoonInvoices.length > 1 ? 's' : ''} Due in 14 Days`,
        titleAr: `${dueSoonInvoices.length} فاتورة تستحق خلال 14 يوم`,
        body: `${dueSoonInvoices.length} invoice(s) are due within two weeks. Follow up to avoid overdues.`,
        bodyAr: `${dueSoonInvoices.length} فاتورة تستحق خلال أسبوعين. تابع لتجنب التأخير.`,
        data: { invoices: dueSoonInvoices.map((i: any) => ({ id: i.id, number: i.invoice_number, dueDate: i.due_date, customer: (i.customer as any)?.name })) },
      });
    }

    // Low cash flow (expenses > collected in last 30 days)
    const fin = summary as any;
    if (fin && Number(fin.expenses) > Number(fin.collected) * 1.1) {
      alerts.push({
        type: 'cash_flow_warning',
        severity: 'high',
        title: 'Cash Flow Warning',
        titleAr: 'تحذير التدفق النقدي',
        body: `In the last 30 days you spent ${money(Number(fin.expenses), cur)} and received ${money(Number(fin.collected), cur)}.`,
        bodyAr: `خلال آخر 30 يومًا صرفت ${money(Number(fin.expenses), cur)} واستلمت ${money(Number(fin.collected), cur)}.`,
        data: { collected: fin.collected, expenses: fin.expenses, netProfit: fin.net_profit },
      });
    }

    // Low collection rate. collection_rate is null when there's no collectible
    // basis — never fire the alert (or show "0%") in that case.
    if (fin && fin.collection_rate != null && Number(fin.collection_rate) < 50 && Number(fin.revenue ?? fin.invoiced) > 0) {
      alerts.push({
        type: 'low_collection_rate',
        severity: 'medium',
        title: `Low Collection Rate: ${fin.collection_rate}%`,
        titleAr: `معدل تحصيل منخفض: ${fin.collection_rate}%`,
        body: `Only ${fin.collection_rate}% of what you invoiced in the last 30 days has been paid so far.`,
        bodyAr: `تم تحصيل ${fin.collection_rate}% فقط مما أصدرته من فواتير خلال آخر 30 يومًا حتى الآن.`,
      });
    }

    return {
      generatedAt: new Date().toISOString(),
      period: '30 days',
      alertCount: alerts.length,
      alerts,
    };
  }
}

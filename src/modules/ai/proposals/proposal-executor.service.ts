import { BadRequestException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { SupabaseService } from '../../../supabase/supabase.service';
import { AuditService } from '../../../common/audit/audit.service';
import { dbError } from '../../../common/db/db-error';
import { CustomersService } from '../../customers/customers.service';
import { InvoicesService } from '../../invoices/invoices.service';
import { InvoiceWhatsAppService } from '../../invoices/invoice-whatsapp.service';
import { PaymentsService } from '../../payments/payments.service';
import { AgentActionsService } from '../agent-actions.service';
import { allowedActions } from '../ai-policy';
import { memberRole } from '../member-role';
import { ReminderTextService } from './reminder-text.service';

/** Runs (or rejects) a proposal the person confirmed, through the same services the app's own screens use. */
@Injectable()
export class ProposalExecutor {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly invoices: InvoicesService,
    private readonly payments: PaymentsService,
    private readonly customers: CustomersService,
    private readonly audit: AuditService,
    private readonly actions: AgentActionsService,
    private readonly reminders: ReminderTextService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  /**
   * Executes a pending proposal through the SAME domain services the screens
   * use (InvoicesService / PaymentsService), under the caller's JWT — so the
   * AI gets no extra powers: same validation, same free-plan limit, same
   * lifecycle rules, same audit trail.
   *
   * The proposal is claimed atomically (pending → executing) first, so a
   * double-tap on Confirm cannot create two invoices.
   */
  async confirm(token: string, userId: string, businessId: string, toolCallId: string) {
    const db = this.supabase.forUser(token);
    const { data: call, error } = await db
      .from('ai_tool_calls')
      .update({ status: 'executing' })
      .eq('id', toolCallId).eq('business_id', businessId).eq('user_id', userId).eq('status', 'pending')
      .gt('expires_at', new Date().toISOString())
      .select('*')
      .maybeSingle();
    if (error) throw dbError(error);
    if (!call) {
      const { data: existing } = await db.from('ai_tool_calls').select('status, expires_at')
        .eq('id', toolCallId).eq('business_id', businessId).eq('user_id', userId).maybeSingle();
      if (existing?.status === 'pending') {
        await db.from('ai_tool_calls').update({ status: 'expired' }).eq('id', toolCallId);
        throw new BadRequestException('This proposal expired. Ask again to get a fresh one.');
      }
      throw new NotFoundException('Proposal not found or already handled.');
    }

    const args = (call.arguments ?? {}) as Record<string, any>;
    try {
      const role = await memberRole(db, businessId, userId);
      // Checked for every action: the role may have changed since the proposal was made.
      const known = allowedActions('owner').includes(call.tool_name);
      if (known && !allowedActions(role).includes(call.tool_name)) throw new ForbiddenException('Your role cannot run this action.');
      let result: unknown;
      switch (call.tool_name) {
        case 'create_invoice':
          result = await this.executeCreateInvoice(token, userId, businessId, args);
          break;
        case 'record_expense':
          result = await this.payments.createExpense(token, userId, businessId, {
            amount: Number(args.amount),
            category: args.category ?? 'Other',
            description: args.description ?? undefined,
            spentAt: args.spent_at ?? undefined,
          });
          break;
        case 'record_payment': {
          if (!args.invoice_id) throw new BadRequestException(`Invoice ${args.invoice_number ?? ''} was not found.`);
          const res = await this.payments.payInvoice(token, userId, businessId, args.invoice_id, {
            amount: Number(args.amount),
            method: args.method,
            paidAt: args.paid_at ? `${args.paid_at}T12:00:00Z` : undefined,
          });
          result = { payment: res.payment, invoice: res.invoice };
          break;
        }
        case 'create_customer':
          if (!args.name) throw new BadRequestException('Customer name is required.');
          result = await this.customers.create(token, businessId, {
            name: String(args.name),
            ...(args.name_ar  ? { nameAr:  String(args.name_ar)  } : {}),
            ...(args.phone    ? { phone:   String(args.phone)    } : {}),
            ...(args.email    ? { email:   String(args.email)    } : {}),
            ...(args.company  ? { company: String(args.company)  } : {}),
            ...(args.notes    ? { notes:   String(args.notes)    } : {}),
          });
          break;
        case 'void_invoice':
          if (!args.invoice_id) throw new BadRequestException(`Invoice ${String(args.invoice_number ?? '')} was not found.`);
          result = await this.invoices.void(token, userId, businessId, String(args.invoice_id));
          break;
        case 'edit_invoice': {
          if (!args.invoice_id) throw new BadRequestException(`Invoice ${String(args.invoice_number ?? '')} was not found.`);
          const patch: Record<string, unknown> = {};
          if (args.due_date)  patch.dueDate       = String(args.due_date);
          if (args.notes !== null && args.notes !== undefined) patch.notes = String(args.notes);
          if (args.discount !== null && args.discount !== undefined) patch.discountAmount = Number(args.discount);
          if (!Object.keys(patch).length) throw new BadRequestException('Nothing to edit — no fields were provided.');
          result = await this.invoices.update(token, userId, businessId, String(args.invoice_id), patch as any);
          break;
        }
        case 'send_payment_reminder':
          if (!args.invoice_id) throw new BadRequestException(`Invoice ${String(args.invoice_number ?? '')} was not found.`);
          // Owner requirement 22 Dec (A5): the confirmed reminder goes out from the business's own WhatsApp number
          // through the Social Inbox — the same service as POST /invoices/:id/remind. No channel → the old
          // wa.me message for the person to send themselves.
          result = await (async () => {
            const wa = (() => { try { return this.moduleRef?.get(InvoiceWhatsAppService, { strict: false }) ?? null; } catch { return null; } })();
            if (wa) {
              try {
                return await wa.send(token, userId, businessId, String(args.invoice_id), 'reminder', { role: role ?? undefined, actor: 'ai' });
              } catch (e: any) {
                if (e?.getResponse?.()?.code !== 'whatsapp_not_connected') throw e;
              }
            }
            return this.reminders.whatsAppReminder(token, businessId, {
              invoiceId: String(args.invoice_id),
              language: (args.language as 'ar' | 'en' | undefined) ?? 'ar',
              note: args.note ? String(args.note) : undefined,
            });
          })();
          break;
        default: {
          if (!this.actions.isAgentAction(call.tool_name)) throw new BadRequestException(`Unknown action: ${call.tool_name}`);
          if (!allowedActions(role).includes(call.tool_name)) throw new ForbiddenException('Your role cannot run this action.');
          result = await this.actions.execute(token, userId, businessId, call.tool_name, args);
        }
      }

      await db.from('ai_tool_calls').update({
        status: 'executed', result: result as any, executed_at: new Date().toISOString(),
      }).eq('id', toolCallId);
      this.audit.record({
        businessId, userId, action: 'ai.confirm', entity: 'ai_tool_calls', entityId: toolCallId,
        details: { tool: call.tool_name },
      });
      return { id: toolCallId, tool: call.tool_name, executed: true, result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await db.from('ai_tool_calls').update({ status: 'failed', result: { error: message.slice(0, 300) } }).eq('id', toolCallId);
      throw err;
    }
  }

  async reject(token: string, userId: string, businessId: string, toolCallId: string) {
    const { data, error } = await this.supabase.forUser(token)
      .from('ai_tool_calls').update({ status: 'rejected' })
      .eq('id', toolCallId).eq('business_id', businessId).eq('user_id', userId).eq('status', 'pending')
      .select('id').maybeSingle();

    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Proposal not found or already handled.');
    return { id: toolCallId, rejected: true };
  }

  private async executeCreateInvoice(token: string, userId: string, businessId: string, args: Record<string, any>) {
    const items = Array.isArray(args.items) ? args.items : [];
    if (!items.length) throw new BadRequestException('The invoice has no items.');
    if (items.some((i: any) => i.unit_price === null || i.unit_price === undefined)) {
      throw new BadRequestException('A price is missing. Tell Raqimo AI the price and try again.');
    }

    let customerId: string | undefined = args.customer_id ?? undefined;
    if (!customerId && args.new_customer && args.customer_name) {
      // The owner saw "new customer" in the proposal and confirmed it.
      const { data, error } = await this.supabase.forUser(token).from('customers')
        .insert({ business_id: businessId, name: String(args.customer_name).slice(0, 120), code: `C-${randomCode()}` })
        .select('id').single();
      if (error) throw dbError(error);
      customerId = data.id;
    }

    const inv = await this.invoices.create(token, userId, businessId, {
      customerId,
      status: 'sent',
      dueDate: args.due_date ?? undefined,
      discountAmount: args.discount ?? 0,
      notes: args.notes ?? undefined,
      items: items.map((i: any) => ({
        description: String(i.description).slice(0, 300),
        quantity: Number(i.quantity),
        unitPrice: Number(i.unit_price),
      })),
    });
    return { id: inv.id, invoice_number: inv.invoice_number, status: inv.status, total: inv.total, currency: inv.currency };
  }
}

function randomCode(): string {
  return Math.random().toString(16).slice(2, 8).toUpperCase().padEnd(6, '0');
}

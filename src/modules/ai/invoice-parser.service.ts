import { Injectable, Logger } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { businessToday } from '../../common/time/business-date';
import { AgentClient } from './agent.client';
import type { ParseInvoiceDto } from './ai.dto';
import { completeWithModel } from './model-call';

/** Speech or text → an invoice draft the person checks before anything is saved. */
@Injectable()
export class InvoiceParser {
  private readonly logger = new Logger(InvoiceParser.name);
  constructor(private readonly supabase: SupabaseService, private readonly agent: AgentClient) {}

  async parseInvoice(token: string, businessId: string, dto: ParseInvoiceDto) {
    const db = this.supabase.forUser(token);

    const [{ data: customers }, { data: products }, { data: business }] = await Promise.all([
      db.from('customers').select('id, code, name, name_ar').eq('business_id', businessId).limit(200),
      db.from('products').select('id, name, name_ar, unit_price').eq('business_id', businessId).eq('is_active', true).limit(200),
      db.from('businesses').select('default_currency, default_vat_rate').eq('id', businessId).maybeSingle(),
    ]);

    const system = [
      'Extract invoice fields from a business owner speaking Egyptian Arabic or English.',
      'Return ONLY a JSON object:',
      '{ "customerName": string|null, "customerId": string|null,',
      '  "items": [{"description":string,"quantity":number,"unitPrice":number|null}],',
      '  "dueDate":"YYYY-MM-DD"|null, "notes":string|null, "confidence":"high"|"medium"|"low" }',
      'Match customerId ONLY against KNOWN CUSTOMERS by name. If uncertain, leave null.',
      'Never invent a price. Use KNOWN PRODUCTS price if item clearly matches, else null.',
      `Today: ${businessToday()}. Resolve relative dates.`,
      `KNOWN CUSTOMERS: ${JSON.stringify(customers ?? [])}`,
      `KNOWN PRODUCTS: ${JSON.stringify(products ?? [])}`,
    ].join('\n');

    // Degraded path: if the agent is not connected or fails at runtime, fall back to
    // a deterministic parse instead of a hard 503. The draft still requires
    // confirmation, so a logged owner can correct it — the feature stays usable
    // when the model is down rather than being entirely unavailable.
    let parsed: Record<string, any>;
    let degraded = false;
    if (!this.agent.ready()) {
      parsed = InvoiceParser.fallbackParseInvoice(dto.transcript, (customers ?? []) as any, (products ?? []) as any);
      degraded = true;
    } else {
      try {
        const raw = await completeWithModel(this.agent, 
          [{ role: 'system', content: system }, { role: 'user', content: dto.transcript.slice(0, 1500) }],
          { json: true, maxTokens: 700, meter: { businessId, kind: 'ai_parse_invoice' } },
        );
        try {
          parsed = JSON.parse(raw.content ?? '{}');
        } catch {
          this.logger.warn('parseInvoice: agent returned unparseable JSON — using deterministic fallback.');
          parsed = InvoiceParser.fallbackParseInvoice(dto.transcript, (customers ?? []) as any, (products ?? []) as any);
          degraded = true;
        }
      } catch (err) {
        this.logger.warn(`parseInvoice: agent unavailable (${(err as Error).message}) — using deterministic fallback.`);
        parsed = InvoiceParser.fallbackParseInvoice(dto.transcript, (customers ?? []) as any, (products ?? []) as any);
        degraded = true;
      }
    }

    const knownIds = new Set((customers ?? []).map((c: any) => c.id));
    const customerId = knownIds.has(parsed.customerId) ? parsed.customerId : null;
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    const cleanItems = items
      .filter((i: any) => typeof i?.description === 'string' && i.description.trim())
      .map((i: any) => ({
        description: String(i.description).slice(0, 300),
        quantity: Number.isFinite(Number(i.quantity)) && Number(i.quantity) > 0 ? Number(i.quantity) : 1,
        // Number(null) is 0: a price the model did not know must be asked for, never sent as free.
        unitPrice: i.unitPrice != null && i.unitPrice !== '' && Number(i.unitPrice) >= 0 ? Number(i.unitPrice) : null,
      }));

    const missing: string[] = [];
    if (!customerId && !parsed.customerName) missing.push('customer');
    if (!customerId && parsed.customerName) missing.push('customer_not_in_list');
    if (!cleanItems.length) missing.push('items');
    if (cleanItems.some((i: any) => i.unitPrice === null)) missing.push('price');

    return {
      requiresConfirmation: true,
      saved: false,
      draft: {
        customerId,
        customerName: parsed.customerName ?? null,
        items: cleanItems,
        dueDate: /^\d{4}-\d{2}-\d{2}$/.test(parsed.dueDate ?? '') ? parsed.dueDate : null,
        notes: typeof parsed.notes === 'string' ? parsed.notes.slice(0, 500) : null,
        currency: business?.default_currency ?? 'EGP',
        vatRate: business?.default_vat_rate ?? 14,
      },
      missingFields: missing,
      confidence: ['high', 'medium', 'low'].includes(parsed.confidence) ? parsed.confidence : 'low',
      degraded,
      source: degraded ? ('fallback' as const) : ('ai' as const),
      transcript: dto.transcript,
    };
  }

  /**
   * Deterministic, model-free invoice parse used when Raqimo AI is unavailable.
   * Matches known customers/products by name appearing in the transcript and
   * otherwise keeps the raw transcript as a single editable line item. Never
   * invents a price — unmatched items come back with a null unitPrice so the
   * owner fills it in on the confirmation screen. Confidence is always 'low'.
   */
  private static fallbackParseInvoice(
    transcript: string,
    customers: Array<{ id: string; name: string; name_ar?: string | null }>,
    products: Array<{ id: string; name: string; name_ar?: string | null; unit_price: number }>,
  ): Record<string, any> {
    const text = (transcript ?? '').trim();
    const lower = text.toLowerCase();

    let customerId: string | null = null;
    let customerName: string | null = null;
    for (const c of customers) {
      const names = [c.name, c.name_ar].filter(Boolean) as string[];
      if (names.some((n) => lower.includes(n.toLowerCase()))) {
        customerId = c.id;
        customerName = c.name;
        break;
      }
    }

    const items: Array<{ description: string; quantity: number; unitPrice: number | null }> = [];
    for (const p of products) {
      const names = [p.name, p.name_ar].filter(Boolean) as string[];
      if (names.some((n) => lower.includes(n.toLowerCase()))) {
        items.push({ description: p.name, quantity: 1, unitPrice: Number(p.unit_price) });
      }
    }
    if (!items.length && text) {
      items.push({ description: text.slice(0, 300), quantity: 1, unitPrice: null });
    }

    return { customerName, customerId, items, dueDate: null, notes: null, confidence: 'low' };
  }
}

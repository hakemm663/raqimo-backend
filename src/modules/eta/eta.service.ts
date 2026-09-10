import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { EtaSignerStrategy, ETA_SIGNER } from './signer.interface';

/**
 * ETA e-invoicing service.
 *
 * Builds the ITIDA-format document from a Raqimo invoice and signs it.
 * The tax profile (taxpayer_id, branch_id, activity_code) must be filled on
 * the business before submission — the service validates those fields and
 * fails with a clear message if they are missing.
 *
 * Submission to the ETA production portal happens here once a ProductionSigner
 * is injected. Until then, sign() raises ServiceUnavailableException.
 *
 * See: https://sdk.invoicing.eta.gov.eg/
 */
@Injectable()
export class EtaService {
  private readonly logger = new Logger(EtaService.name);

  constructor(
    private readonly supabase: SupabaseService,
    @Inject(ETA_SIGNER) private readonly signer: EtaSignerStrategy,
  ) {}

  async buildDocument(token: string, businessId: string, invoiceId: string) {
    const db = this.supabase.forUser(token);

    const [{ data: invoice }, { data: business }] = await Promise.all([
      db
        .from('invoices')
        .select(`
          id, invoice_number, issue_date, currency, subtotal,
          discount_amount, vat_rate, vat_amount, total, notes,
          customer:customers(id, name, name_ar, tax_number, address),
          items:invoice_items(description, quantity, unit_price, line_total, position)
        `)
        .eq('business_id', businessId)
        .eq('id', invoiceId)
        .maybeSingle(),
      db
        .from('businesses')
        .select('name, name_ar, address, tax_number, eta_taxpayer_id, eta_branch_id, eta_activity_code')
        .eq('id', businessId)
        .maybeSingle(),
    ]);

    if (!invoice) throw new BadRequestException('Invoice not found.');

    const missing: string[] = [];
    if (!business?.eta_taxpayer_id) missing.push('eta_taxpayer_id');
    if (!business?.eta_branch_id)   missing.push('eta_branch_id');
    if (!business?.eta_activity_code) missing.push('eta_activity_code');
    if (!business?.tax_number)      missing.push('tax_number');
    if (missing.length) {
      throw new BadRequestException(
        `Cannot build an ETA document. Complete the tax profile first: missing ${missing.join(', ')}.`,
      );
    }

    const document: Record<string, unknown> = {
      issuer: {
        type: 'B',
        id: business!.eta_taxpayer_id,
        name: business!.name,
        address: { branchId: business!.eta_branch_id },
      },
      receiver: {
        type: 'B',
        id: (invoice.customer as any)?.tax_number ?? '',
        name: (invoice.customer as any)?.name ?? 'Individual',
      },
      documentType: 'I',
      documentTypeVersion: '1.0',
      internalId: invoice.invoice_number,
      dateTimeIssued: new Date(invoice.issue_date).toISOString(),
      taxpayerActivityCode: business!.eta_activity_code,
      invoiceLines: (Array.isArray(invoice.items) ? invoice.items : []).map((it: any) => ({
        description: it.description,
        quantity: it.quantity,
        unitValue: { currencySold: invoice.currency, amountEGP: it.unit_price },
        total: it.line_total,
      })),
      totalDiscountAmount: invoice.discount_amount ?? 0,
      taxTotals: [{ taxType: 'T1', amount: invoice.vat_amount ?? 0 }],
      netAmount: invoice.subtotal ?? 0,
      totalAmount: invoice.total ?? 0,
      extraDiscountAmount: 0,
      totalItemsDiscountAmount: 0,
    };

    this.logger.debug(`ETA document built for invoice ${invoice.invoice_number}`);
    return document;
  }

  async submitInvoice(token: string, businessId: string, invoiceId: string) {
    const document = await this.buildDocument(token, businessId, invoiceId);
    const signed = await this.signer.sign(document);
    // TODO: POST to https://api.preprod.invoicing.eta.gov.eg/api/v1/documentsubmissions
    //       (or the production URL when ETA_ENVIRONMENT=production)
    //       Store the ETA uuid and long id from the response on the invoice.
    return { status: 'signed', document: signed };
  }
}

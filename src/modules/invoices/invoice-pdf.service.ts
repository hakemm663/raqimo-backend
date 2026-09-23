import { Injectable, Logger } from '@nestjs/common';
import type { Browser } from 'puppeteer-core';

/**
 * Renders an invoice HTML template to a PDF buffer using headless Chromium.
 *
 * One shared Browser instance is kept alive for the lifetime of the process.
 * Each PDF render opens a Page, generates the PDF, and closes the Page.
 * The Browser is created lazily on first use.
 *
 * Two runtimes:
 *   - Local / long-running host: full `puppeteer` (bundles its own Chromium).
 *   - Serverless (Vercel/Lambda): `puppeteer-core` + `@sparticuz/chromium`,
 *     which ships a Chromium build sized to fit a serverless function.
 * The environment is detected once via VERCEL / AWS_LAMBDA_FUNCTION_NAME.
 */
@Injectable()
export class InvoicePdfService {
  private readonly logger = new Logger(InvoicePdfService.name);
  private browser: Browser | null = null;
  private readonly isServerless = !!process.env.VERCEL || !!process.env.AWS_LAMBDA_FUNCTION_NAME;

  /** Open a PDF from structured invoice data. Returns the raw bytes. */
  async render(data: InvoiceRenderData): Promise<Buffer> {
    const browser = await this.getBrowser();
    const page = await browser.newPage();
    try {
      const html = buildHtml(data);
      await page.setContent(html, { waitUntil: 'load' });
      const pdf = await page.pdf({
        format: 'A4',
        printBackground: true,
        margin: { top: '0', right: '0', bottom: '0', left: '0' },
      });
      return Buffer.from(pdf);
    } finally {
      await page.close();
    }
  }

  private async getBrowser(): Promise<Browser> {
    if (this.browser && this.browser.connected) return this.browser;

    if (this.isServerless) {
      // Serverless: puppeteer-core drives the slim @sparticuz/chromium build.
      const chromium = (await import('@sparticuz/chromium')).default;
      const puppeteerCore = await import('puppeteer-core');
      this.browser = await puppeteerCore.launch({
        args: chromium.args,
        executablePath: await chromium.executablePath(),
        headless: true,
      });
      this.logger.log('Serverless Chromium (@sparticuz/chromium) launched for PDF rendering');
    } else {
      // Local / long-running host: full puppeteer with its bundled Chromium.
      // The specifier is held in a variable so serverless bundlers (Vercel/nft)
      // don't try to include the dev-only `puppeteer` package.
      const localSpecifier = 'puppeteer';
      const puppeteerFull: any = await import(localSpecifier);
      this.browser = (await puppeteerFull.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
      })) as unknown as Browser;
      this.logger.log('Headless Chromium launched for PDF rendering');
    }
    return this.browser;
  }

  /** Called on application shutdown to release the browser process. */
  async onApplicationShutdown() {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
  }
}

// ─── Data shape ────────────────────────────────────────────────────────────────

export interface InvoiceRenderData {
  invoice: {
    invoice_number: string;
    status: string;
    currency: string;
    issue_date: string;
    due_date: string | null;
    subtotal: number;
    discount_amount: number;
    vat_rate: number;
    vat_amount: number;
    total: number;
    amount_paid: number;
    notes: string | null;
  };
  customer: {
    name: string;
    name_ar: string | null;
    code: string | null;
    phone: string | null;
    email: string | null;
    company: string | null;
    address: string | null;
    tax_number: string | null;
  } | null;
  business: {
    name: string;
    name_ar: string | null;
    logo_url?: string | null;
    tax_number: string | null;
    commercial_register: string | null;
    phone: string | null;
    email: string | null;
    address: string | null;
    bank_name: string | null;
    bank_account_number: string | null;
    bank_iban: string | null;
    instapay_handle: string | null;
    wallet_number: string | null;
  };
  items: Array<{
    description: string;
    description_ar: string | null;
    quantity: number;
    unit_price: number;
    line_total: number;
    position: number;
  }>;
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

const STATUS_LABELS: Record<string, { label: string; labelAr: string; color: string; bg: string }> = {
  draft:   { label: 'Draft',   labelAr: 'مسودة',   color: '#64748b', bg: '#f1f5f9' },
  sent:    { label: 'Sent',    labelAr: 'مُرسلة',  color: '#2563eb', bg: '#eff6ff' },
  partial: { label: 'Partial', labelAr: 'جزئي',    color: '#d97706', bg: '#fffbeb' },
  paid:    { label: 'Paid',    labelAr: 'مدفوعة',  color: '#16a34a', bg: '#f0fdf4' },
  overdue: { label: 'Overdue', labelAr: 'متأخرة',  color: '#dc2626', bg: '#fef2f2' },
  void:    { label: 'Void',    labelAr: 'ملغاة',   color: '#9ca3af', bg: '#f9fafb' },
};

const fmt = (n: number, currency: string) =>
  new Intl.NumberFormat('en-EG', { style: 'decimal', minimumFractionDigits: 2, maximumFractionDigits: 2 })
    .format(n) + ' ' + currency;

const fmtDate = (d: string | null) =>
  d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';

const esc = (s: string | null | undefined) =>
  (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ─── HTML builder ──────────────────────────────────────────────────────────────

function buildHtml(d: InvoiceRenderData): string {
  const { invoice, customer, business, items } = d;
  const currency = invoice.currency || 'EGP';
  const status = STATUS_LABELS[invoice.status] ?? STATUS_LABELS['draft'];
  const outstanding = Math.max(0, Number(invoice.total) - Number(invoice.amount_paid));

  // Payment instructions block — only show rows that have a value
  const paymentRows: string[] = [];
  if (business.bank_name || business.bank_iban || business.bank_account_number) {
    paymentRows.push(`<div class="pay-label">Bank Transfer</div>`);
    if (business.bank_name) paymentRows.push(`<div class="pay-val">${esc(business.bank_name)}</div>`);
    if (business.bank_iban) paymentRows.push(`<div class="pay-val">IBAN: ${esc(business.bank_iban)}</div>`);
    if (business.bank_account_number) paymentRows.push(`<div class="pay-val">Account: ${esc(business.bank_account_number)}</div>`);
  }
  if (business.instapay_handle) {
    paymentRows.push(`<div class="pay-label">InstaPay</div><div class="pay-val">${esc(business.instapay_handle)}</div>`);
  }
  if (business.wallet_number) {
    paymentRows.push(`<div class="pay-label">Mobile Wallet</div><div class="pay-val">${esc(business.wallet_number)}</div>`);
  }

  const hasPayment = paymentRows.length > 0;

  return `<!DOCTYPE html>
<html lang="en" dir="ltr">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(invoice.invoice_number)}</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: -apple-system, 'Segoe UI', Arial, sans-serif;
    font-size: 10pt;
    color: #1e293b;
    background: #fff;
  }

  /* ── Header band ── */
  .header {
    background: linear-gradient(135deg, #0f172a 0%, #1e3a5f 100%);
    padding: 28px 36px 24px;
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
  }
  .wordmark { color: #10b981; font-size: 28pt; font-weight: 800; letter-spacing: -1px; }
  .tagline  { color: #94a3b8; font-size: 8pt; margin-top: 2px; }
  .inv-meta { text-align: right; }
  .inv-number { color: #f8fafc; font-size: 16pt; font-weight: 700; }
  .inv-sub    { color: #94a3b8; font-size: 8.5pt; margin-top: 4px; }
  .status-badge {
    display: inline-block;
    margin-top: 8px;
    padding: 3px 10px;
    border-radius: 12px;
    font-size: 8pt;
    font-weight: 700;
    letter-spacing: 0.5px;
    text-transform: uppercase;
    color: ${status.color};
    background: ${status.bg};
  }

  /* ── Parties row ── */
  .parties {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0;
    border-bottom: 1px solid #e2e8f0;
  }
  .party { padding: 20px 36px; }
  .party + .party { border-left: 1px solid #e2e8f0; }
  .party-label {
    font-size: 7.5pt;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.8px;
    color: #10b981;
    margin-bottom: 6px;
  }
  .party-name { font-size: 12pt; font-weight: 700; color: #0f172a; }
  .party-name-ar { font-size: 10pt; color: #475569; direction: rtl; }
  .party-detail { font-size: 8.5pt; color: #64748b; margin-top: 2px; }

  /* ── Dates strip ── */
  .dates-strip {
    display: flex;
    gap: 0;
    background: #f8fafc;
    border-bottom: 1px solid #e2e8f0;
  }
  .date-cell {
    flex: 1;
    padding: 12px 36px;
    border-right: 1px solid #e2e8f0;
  }
  .date-cell:last-child { border-right: none; }
  .date-lbl  { font-size: 7.5pt; font-weight: 700; text-transform: uppercase; letter-spacing: 0.6px; color: #94a3b8; }
  .date-val  { font-size: 10pt; font-weight: 600; color: #0f172a; margin-top: 3px; }

  /* ── Items table ── */
  .items-wrap { padding: 0 36px; margin-top: 20px; }
  table { width: 100%; border-collapse: collapse; }
  thead th {
    background: #0f172a;
    color: #94a3b8;
    font-size: 7.5pt;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.6px;
    padding: 8px 10px;
    text-align: left;
  }
  thead th:last-child { text-align: right; }
  thead th.col-qty,
  thead th.col-price { text-align: right; }
  tbody tr:nth-child(even) td { background: #f8fafc; }
  tbody td {
    padding: 9px 10px;
    font-size: 9pt;
    border-bottom: 1px solid #e2e8f0;
    vertical-align: top;
  }
  .td-desc-ar { font-size: 8pt; color: #64748b; direction: rtl; margin-top: 2px; }
  .td-right { text-align: right; }
  .td-num   { text-align: right; font-variant-numeric: tabular-nums; }

  /* ── Totals ── */
  .totals-wrap {
    display: flex;
    justify-content: flex-end;
    padding: 0 36px;
    margin-top: 16px;
  }
  .totals-table { width: 280px; }
  .tot-row { display: flex; justify-content: space-between; padding: 4px 0; font-size: 9pt; }
  .tot-label { color: #64748b; }
  .tot-val   { font-variant-numeric: tabular-nums; }
  .tot-discount .tot-val { color: #dc2626; }
  .tot-divider { border-top: 1px solid #e2e8f0; margin: 6px 0; }
  .tot-total   { border-top: 2px solid #0f172a; padding-top: 6px; margin-top: 2px; }
  .tot-total .tot-label { font-size: 11pt; font-weight: 700; color: #0f172a; }
  .tot-total .tot-val   { font-size: 11pt; font-weight: 700; color: #0f172a; }
  .tot-paid .tot-val    { color: #16a34a; font-weight: 600; }
  .tot-outstanding .tot-label { color: #0f172a; font-weight: 600; }
  .tot-outstanding .tot-val   { color: #2563eb; font-weight: 700; }

  /* ── Payment instructions ── */
  .payment-wrap {
    margin: 20px 36px 0;
    background: #f0fdf4;
    border: 1px solid #bbf7d0;
    border-radius: 8px;
    padding: 14px 16px;
  }
  .payment-title {
    font-size: 8pt;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.7px;
    color: #16a34a;
    margin-bottom: 8px;
  }
  .pay-label { font-size: 7.5pt; font-weight: 700; color: #374151; margin-top: 6px; }
  .pay-val   { font-size: 8.5pt; color: #4b5563; }

  /* ── Notes ── */
  .notes-wrap {
    margin: 16px 36px 0;
    background: #fffbeb;
    border-left: 3px solid #f59e0b;
    padding: 10px 14px;
    border-radius: 0 6px 6px 0;
  }
  .notes-label { font-size: 7.5pt; font-weight: 700; text-transform: uppercase; letter-spacing: 0.6px; color: #d97706; margin-bottom: 4px; }
  .notes-text  { font-size: 8.5pt; color: #92400e; line-height: 1.5; }

  /* ── Footer ── */
  .footer {
    margin-top: 28px;
    background: #f8fafc;
    border-top: 1px solid #e2e8f0;
    padding: 14px 36px;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .footer-brand { font-size: 8pt; color: #94a3b8; }
  .footer-brand strong { color: #10b981; }
  .footer-page  { font-size: 7.5pt; color: #cbd5e1; }
</style>
</head>
<body>

<!-- Header -->
<div class="header">
  <div>
    <div class="wordmark">Raqimo</div>
    <div class="tagline">رقيمو · Smart Business Finance</div>
  </div>
  <div class="inv-meta">
    <div class="inv-number">${esc(invoice.invoice_number)}</div>
    <div class="inv-sub">Issued ${fmtDate(invoice.issue_date)}</div>
    <div class="status-badge">${status.label} · ${status.labelAr}</div>
  </div>
</div>

<!-- Parties -->
<div class="parties">
  <div class="party">
    <div class="party-label">Issued by</div>
    ${business.logo_url ? `<img src="${esc(business.logo_url)}" alt="" style="max-height:48px;max-width:160px;margin-bottom:6px;object-fit:contain" />` : ''}
    <div class="party-name">${esc(business.name)}</div>
    ${business.name_ar ? `<div class="party-name-ar">${esc(business.name_ar)}</div>` : ''}
    ${business.tax_number ? `<div class="party-detail">Tax ID: ${esc(business.tax_number)}</div>` : ''}
    ${business.commercial_register ? `<div class="party-detail">Reg: ${esc(business.commercial_register)}</div>` : ''}
    ${business.phone ? `<div class="party-detail">Phone: ${esc(business.phone)}</div>` : ''}
    ${business.email ? `<div class="party-detail">Email: ${esc(business.email)}</div>` : ''}
    ${business.address ? `<div class="party-detail">${esc(business.address)}</div>` : ''}
  </div>
  <div class="party">
    <div class="party-label">Billed to</div>
    ${customer ? `
    <div class="party-name">${esc(customer.company || customer.name)}</div>
    ${customer.name_ar ? `<div class="party-name-ar">${esc(customer.name_ar)}</div>` : ''}
    ${customer.code ? `<div class="party-detail">Code: ${esc(customer.code)}</div>` : ''}
    ${customer.tax_number ? `<div class="party-detail">Tax ID: ${esc(customer.tax_number)}</div>` : ''}
    ${customer.phone ? `<div class="party-detail">Phone: ${esc(customer.phone)}</div>` : ''}
    ${customer.email ? `<div class="party-detail">Email: ${esc(customer.email)}</div>` : ''}
    ${customer.address ? `<div class="party-detail">${esc(customer.address)}</div>` : ''}
    ` : '<div class="party-detail" style="color:#94a3b8">—</div>'}
  </div>
</div>

<!-- Dates strip -->
<div class="dates-strip">
  <div class="date-cell">
    <div class="date-lbl">Issue Date</div>
    <div class="date-val">${fmtDate(invoice.issue_date)}</div>
  </div>
  <div class="date-cell">
    <div class="date-lbl">Due Date</div>
    <div class="date-val">${fmtDate(invoice.due_date)}</div>
  </div>
  <div class="date-cell">
    <div class="date-lbl">Currency</div>
    <div class="date-val">${esc(currency)}</div>
  </div>
  <div class="date-cell">
    <div class="date-lbl">VAT Rate</div>
    <div class="date-val">${invoice.vat_rate}%</div>
  </div>
</div>

<!-- Line items -->
<div class="items-wrap">
  <table>
    <thead>
      <tr>
        <th style="width:4%">#</th>
        <th style="width:48%">Description</th>
        <th class="col-qty" style="width:12%">Qty</th>
        <th class="col-price" style="width:18%">Unit Price</th>
        <th class="col-price" style="width:18%">Total</th>
      </tr>
    </thead>
    <tbody>
      ${[...items].sort((a, b) => a.position - b.position).map((item, i) => `
      <tr>
        <td style="color:#94a3b8">${i + 1}</td>
        <td>
          ${esc(item.description)}
          ${item.description_ar ? `<div class="td-desc-ar">${esc(item.description_ar)}</div>` : ''}
        </td>
        <td class="td-num">${Number(item.quantity).toLocaleString()}</td>
        <td class="td-num">${fmt(Number(item.unit_price), currency)}</td>
        <td class="td-num">${fmt(Number(item.line_total), currency)}</td>
      </tr>`).join('')}
    </tbody>
  </table>
</div>

<!-- Totals -->
<div class="totals-wrap">
  <div class="totals-table">
    <div class="tot-row">
      <span class="tot-label">Subtotal</span>
      <span class="tot-val">${fmt(Number(invoice.subtotal), currency)}</span>
    </div>
    ${Number(invoice.discount_amount) > 0 ? `
    <div class="tot-row tot-discount">
      <span class="tot-label">Discount</span>
      <span class="tot-val">−${fmt(Number(invoice.discount_amount), currency)}</span>
    </div>` : ''}
    <div class="tot-row">
      <span class="tot-label">VAT (${invoice.vat_rate}%)</span>
      <span class="tot-val">${fmt(Number(invoice.vat_amount), currency)}</span>
    </div>
    <div class="tot-divider"></div>
    <div class="tot-row tot-total">
      <span class="tot-label">Total</span>
      <span class="tot-val">${fmt(Number(invoice.total), currency)}</span>
    </div>
    ${Number(invoice.amount_paid) > 0 ? `
    <div class="tot-row tot-paid">
      <span class="tot-label">Paid</span>
      <span class="tot-val">−${fmt(Number(invoice.amount_paid), currency)}</span>
    </div>
    <div class="tot-row tot-outstanding">
      <span class="tot-label">Outstanding</span>
      <span class="tot-val">${fmt(outstanding, currency)}</span>
    </div>` : ''}
  </div>
</div>

${hasPayment ? `
<!-- Payment instructions -->
<div class="payment-wrap">
  <div class="payment-title">Payment Instructions</div>
  ${paymentRows.join('\n  ')}
</div>` : ''}

${invoice.notes ? `
<!-- Notes -->
<div class="notes-wrap">
  <div class="notes-label">Notes</div>
  <div class="notes-text">${esc(invoice.notes)}</div>
</div>` : ''}

<!-- Footer -->
<div class="footer">
  <div class="footer-brand">
    Generated by <strong>Raqimo</strong> (رقيمو) · Smart Business Finance
  </div>
  <div class="footer-page">${esc(invoice.invoice_number)}</div>
</div>

</body>
</html>`;
}

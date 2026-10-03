import { buildHtml, InvoiceRenderData } from './invoice-pdf.service';

const base: InvoiceRenderData = {
  invoice: { invoice_number: 'INV-1', status: 'sent', currency: 'EGP', issue_date: '2026-09-01', due_date: null,
    subtotal: 100, discount_amount: 0, vat_rate: 0, vat_amount: 0, total: 100, amount_paid: 0, notes: null },
  customer: { name: 'Mona' },
  business: { name: 'Shop', logo_url: null },
  items: [{ description: 'Work', quantity: 1, unit_price: 100, line_total: 100, position: 0 }],
};

describe('invoice PDF HTML', () => {
  it('escapes user text (no HTML/script injection into the PDF)', () => {
    const html = buildHtml({ ...base, items: [{ ...base.items[0], description: '<script>alert(1)</script>"' }] });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
  });
  it('omits the VAT line for businesses that do not charge VAT', () => {
    expect(buildHtml(base)).not.toContain('VAT 0%');
    expect(buildHtml({ ...base, invoice: { ...base.invoice, vat_rate: 14, vat_amount: 14, total: 114 } })).toContain('VAT 14%');
  });
  it('only embeds logos from our own storage', () => {
    expect(buildHtml({ ...base, business: { name: 'S', logo_url: 'https://evil.example/x.png' } })).not.toContain('evil.example');
    const ok = 'https://abc.supabase.co/storage/v1/object/public/business-logos/b/logo.png';
    expect(buildHtml({ ...base, business: { name: 'S', logo_url: ok } })).toContain(ok);
  });
  it('shows the balance still due on a partly paid invoice', () => {
    const html = buildHtml({ ...base, invoice: { ...base.invoice, amount_paid: 40, status: 'partial' } });
    expect(html).toContain('Balance due');
    expect(html).toContain('60.00');
  });
});

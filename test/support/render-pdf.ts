/**
 * Child-process helper for src/modules/invoices/invoice-pdf.render.spec.ts.
 * Jest's CommonJS module runtime cannot load the ESM-only `puppeteer`, so the
 * spec runs the REAL InvoicePdfService here under tsx (plain Node ESM) instead.
 *
 *   tsx test/support/render-pdf.ts <job.json> <out-dir>
 *   job: { invoice?: InvoiceRenderData, texts?: string[] }
 * Writes invoice.pdf / text-<i>.pdf to <out-dir> and prints one JSON line
 * { invoiceMs } on stdout.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { InvoicePdfService } from '../../src/modules/invoices/invoice-pdf.service';

async function main() {
  const [jobPath, outDir] = process.argv.slice(2);
  const job = JSON.parse(readFileSync(jobPath, 'utf8'));
  const svc = new InvoicePdfService();
  const out: Record<string, number> = {};
  try {
    if (job.invoice) {
      const t0 = Date.now();
      writeFileSync(join(outDir, 'invoice.pdf'), await svc.render(job.invoice));
      out.invoiceMs = Date.now() - t0;
    }
    const browser = await (svc as any).getBrowser();
    for (const [i, text] of (job.texts ?? []).entries()) {
      const page = await browser.newPage();
      try {
        await page.setContent(`<style>${(svc as any).fonts()} body{font-family:Cairo}</style><p dir="rtl">${text}</p>`, { waitUntil: 'load' });
        writeFileSync(join(outDir, `text-${i}.pdf`), Buffer.from(await page.pdf({ format: 'A4' })));
      } finally {
        await page.close();
      }
    }
  } finally {
    await svc.onApplicationShutdown();
  }
  process.stdout.write(JSON.stringify(out) + '\n');
}
main().catch((e) => { process.stderr.write(String(e?.message ?? e) + '\n'); process.exit(1); });

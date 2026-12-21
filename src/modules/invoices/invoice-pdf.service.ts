import { Injectable, Logger, OnApplicationShutdown, ServiceUnavailableException } from '@nestjs/common';
import type { Browser } from 'puppeteer-core';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cairoBold, cairoRegular, jakartaBold, jakartaRegular } from './invoice-fonts';

/**
 * Renders an invoice to a PDF with headless Chromium (the only renderer that
 * shapes Arabic correctly and mixes RTL/LTR text properly).
 *
 * Two runtimes:
 *   - Local / long-running host: full `puppeteer` (bundles its own Chromium).
 *   - Serverless (Vercel): `puppeteer-core` + `@sparticuz/chromium-min`, whose
 *     compressed Chromium is downloaded at cold-start from `CHROMIUM_PACK_URL`
 *     (no large binary to bundle). data-platform provisions the dependency and
 *     the env var.
 *
 * Fonts are embedded in the HTML from a base64 TS module (Cairo for Arabic +
 * Latin, Plus Jakarta Sans for Latin), so output is identical everywhere —
 * serverless Chromium ships with no Arabic fonts at all — and the renderer
 * never touches the filesystem (assets are not reliably bundled on Vercel).
 *
 * The business logo is fetched server-side and inlined as a `data:` URI BEFORE
 * render, so no remote resource can gate (or fail) the page load. A slow or
 * unreachable logo degrades to a logo-less PDF; it never blocks the render.
 */
@Injectable()
export class InvoicePdfService implements OnApplicationShutdown {
  private readonly logger = new Logger(InvoicePdfService.name);
  private browser: Browser | null = null;
  private launching: Promise<Browser> | null = null;
  private readonly isServerless = !!process.env.VERCEL || !!process.env.AWS_LAMBDA_FUNCTION_NAME;
  private fontCss: string | null = null;
  /** What the last launch attempt used, for the failure log (no PII). */
  private launchInfo = 'not started';

  /** Render structured invoice data to PDF bytes. */
  async render(data: InvoiceRenderData): Promise<Buffer> {
    let browser: Browser;
    try {
      browser = await this.getBrowser();
    } catch (err) {
      // The real cause goes to the server log (runtime, versions, the launcher's
      // own message and a fix hint) — never to the client, and no invoice data.
      this.logger.error(`Chromium failed to start [${this.launchInfo}]: ${launchCause(err)}`);
      throw new ServiceUnavailableException('PDF generation is temporarily unavailable. Please try again shortly.');
    }
    // Inline the logo (if any) BEFORE render so the page has no remote resources
    // to wait on. Failure here degrades to no logo — it must never block output.
    const logoDataUri = await this.inlineLogo(data.business.logo_url);
    const renderData: InvoiceRenderData =
      logoDataUri === data.business.logo_url
        ? data
        : { ...data, business: { ...data.business, logo_url: logoDataUri } };
    const page = await browser.newPage();
    try {
      await page.setContent(buildHtml(renderData, this.fonts()), { waitUntil: 'load', timeout: 15_000 });
      const pdf = await page.pdf({
        format: 'A4',
        printBackground: true,
        preferCSSPageSize: true,
        margin: { top: '0', right: '0', bottom: '0', left: '0' },
        timeout: 20_000,
      });
      return Buffer.from(pdf);
    } catch (err) {
      this.logger.error(`PDF render failed: ${(err as Error).message}`);
      throw new ServiceUnavailableException('We could not create the PDF right now. Please try again.');
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  /** @font-face rules with the fonts inlined as data URIs (built once, no I/O). */
  private fonts(): string {
    if (this.fontCss !== null) return this.fontCss;
    const face = (family: string, b64: string, weight: number) =>
      `@font-face{font-family:'${family}';src:url(data:font/ttf;base64,${b64}) format('truetype');font-weight:${weight};font-style:normal;}`;
    this.fontCss = [
      face('Jakarta', jakartaRegular, 400),
      face('Jakarta', jakartaBold, 700),
      face('Cairo', cairoRegular, 400),
      face('Cairo', cairoBold, 700),
    ].join('\n');
    return this.fontCss;
  }

  /**
   * Fetch the business logo and return it as a `data:` URI, or null to render
   * without a logo. Only our own storage is fetched (allowlist in `safeLogo`),
   * with a short timeout and a hard size cap; any failure falls back to null.
   */
  private async inlineLogo(url?: string | null): Promise<string | null> {
    const safe = safeLogo(url);
    if (!safe || safe.startsWith('data:')) return safe ?? null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_500);
    try {
      const res = await fetch(safe, { signal: controller.signal });
      if (!res.ok) {
        this.logger.warn(`Invoice logo fetch returned ${res.status}; rendering without logo.`);
        return null;
      }
      const type = (res.headers.get('content-type') || '').toLowerCase();
      if (!type.startsWith('image/')) {
        this.logger.warn(`Invoice logo had non-image content-type "${type}"; rendering without logo.`);
        return null;
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length === 0 || bytes.length > 2_000_000) {
        this.logger.warn(`Invoice logo size ${bytes.length} out of bounds; rendering without logo.`);
        return null;
      }
      return `data:${type};base64,${bytes.toString('base64')}`;
    } catch (err) {
      this.logger.warn(`Invoice logo could not be inlined (${(err as Error).message}); rendering without logo.`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async getBrowser(): Promise<Browser> {
    if (this.browser?.connected) return this.browser;
    if (this.launching) return this.launching;
    this.launching = this.launch().finally(() => { this.launching = null; });
    this.browser = await this.launching;
    return this.browser;
  }

  private async launch(): Promise<Browser> {
    const base = `node=${process.version} platform=${process.platform}-${process.arch}`;
    if (this.isServerless) {
      // BOTH @sparticuz/chromium-min and puppeteer-core are ESM-only in these
      // versions (package.json "type":"module"). This service compiles to
      // CommonJS, where TypeScript downlevels `await import('…')` into
      // `require('…')` — and require() of an ES module throws "require() of ES
      // Module … not supported" at runtime (the production PDF failure). So:
      //   1) require.resolve() (static string literals) make Vercel's file tracer
      //      BUNDLE both packages into the function. It only resolves the path —
      //      it does NOT load/execute the ESM module, so no require error.
      //   2) load them with a GENUINE dynamic import built via Function, so
      //      TypeScript leaves it a real ESM import() instead of require().
      const chromiumEntry = require.resolve('@sparticuz/chromium-min'); // trace anchor only (no load)
      require.resolve('puppeteer-core');                                // trace anchor only (no load)
      const esmImport = new Function('s', 'return import(s)') as (s: string) => Promise<any>;
      const chromium: any = (await esmImport('@sparticuz/chromium-min')).default;
      const puppeteerCoreMod: any = await esmImport('puppeteer-core');
      const launch = puppeteerCoreMod.launch ?? puppeteerCoreMod.default?.launch;
      // The pack must be the SAME Chromium build as the installed
      // @sparticuz/chromium-min (and that one is paired with puppeteer-core's
      // Chrome major). A CHROMIUM_PACK_URL for another version is replaced by
      // the matching release asset, with a warning, so env drift cannot break PDFs.
      const pack = resolvePackUrl(process.env.CHROMIUM_PACK_URL, packageVersion(chromiumEntry), process.arch);
      if (pack.note) this.logger.warn(pack.note);
      this.launchInfo = `runtime=serverless ${base} pack=${pack.url}`;
      this.logger.log(`Serverless Chromium pack: ${pack.url}`);
      const browser = (await launch({
        args: chromium.args,
        executablePath: await chromium.executablePath(pack.url),
        headless: true,
      })) as unknown as Browser;
      this.logger.log('Serverless Chromium launched for PDF rendering');
      return browser;
    }
    // Held in a variable so serverless bundlers don't trace the dev-only package.
    const localSpecifier = 'puppeteer';
    const puppeteerFull: any = await import(localSpecifier);
    const options = {
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    };
    let expected = 'unknown';
    try { expected = String((await puppeteerFull.executablePath?.()) ?? 'unknown'); } catch { /* reported by launch below */ }
    this.launchInfo = `runtime=local ${base} chrome=${expected}`;
    try {
      const browser = (await puppeteerFull.launch(options)) as unknown as Browser;
      this.logger.log('Headless Chromium launched for PDF rendering');
      return browser;
    } catch (err) {
      // Puppeteer's own Chrome is missing when npm skipped its postinstall (npm 11
      // blocks install scripts not listed in package.json "allowScripts") or after
      // a puppeteer upgrade that wants a newer Chrome. Fall back to an installed
      // Chrome/Chromium so local PDFs keep working, and say how to fix it properly.
      const fallback = process.env.PUPPETEER_EXECUTABLE_PATH ? null : systemChrome();
      if (!fallback) throw err;
      this.logger.warn(`Puppeteer's Chrome did not start (${launchCause(err)}); using the system browser at ${fallback}.`);
      this.launchInfo = `runtime=local ${base} chrome=${fallback} (system fallback)`;
      const browser = (await puppeteerFull.launch({ ...options, executablePath: fallback })) as unknown as Browser;
      this.logger.log('Headless Chromium launched for PDF rendering (system browser)');
      return browser;
    }
  }

  async onApplicationShutdown() {
    if (this.browser) {
      await this.browser.close().catch(() => undefined);
      this.browser = null;
    }
  }
}

// ─── Launch helpers (exported for tests) ──────────────────────────────────────

const SPARTICUZ_RELEASES = 'https://github.com/Sparticuz/chromium/releases/download';
/** Used only if the installed @sparticuz/chromium-min version cannot be read. */
export const FALLBACK_CHROMIUM_VERSION = '158.0.1';

/**
 * The Chromium pack URL for serverless. Defaults to the release asset of the
 * INSTALLED @sparticuz/chromium-min version. A CHROMIUM_PACK_URL is honoured
 * (self-hosted mirror) unless it names a different `vX.Y.Z` release: a binary
 * that does not match the package's code fails to start, so the matching
 * default wins and `note` says why. A stale `-pack.tar` asset name (renamed to
 * `-pack.<arch>.tar` in v153) is corrected.
 */
export function resolvePackUrl(envUrl: string | undefined, installed: string | null, arch: string = 'x64'): { url: string; note?: string } {
  const a = arch === 'arm64' ? 'arm64' : 'x64';
  const v = installed ?? FALLBACK_CHROMIUM_VERSION;
  const fallback = `${SPARTICUZ_RELEASES}/v${v}/chromium-v${v}-pack.${a}.tar`;
  const given = (envUrl ?? '').trim();
  if (!given) return { url: fallback };
  const url = given.replace(/-pack\.tar(\?|#|$)/, `-pack.${a}.tar$1`);
  const named = /\/v(\d+\.\d+\.\d+)\//.exec(url)?.[1] ?? /chromium-v(\d+\.\d+\.\d+)-pack/.exec(url)?.[1];
  if (installed && named && named !== installed) {
    return { url: fallback, note: `CHROMIUM_PACK_URL names Chromium v${named} but @sparticuz/chromium-min is v${installed}; using ${fallback}. Update or remove CHROMIUM_PACK_URL.` };
  }
  return { url };
}

/** `version` from the package.json above a resolved entry file, or null. */
function packageVersion(entry: string): string | null {
  let dir = dirname(entry);
  for (let i = 0; i < 5; i++) {
    const pj = join(dir, 'package.json');
    if (existsSync(pj)) {
      try { return String(JSON.parse(readFileSync(pj, 'utf8')).version ?? '') || null; } catch { return null; }
    }
    dir = dirname(dir);
  }
  return null;
}

/** An installed Chrome/Chromium for local development, or null. */
export function systemChrome(platform: string = process.platform, exists: (p: string) => boolean = existsSync): string | null {
  const home = process.env.HOME ?? '';
  const candidates =
    platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          `${home}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
        ]
      : platform === 'linux'
        ? ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
        : [];
  return candidates.find((p) => exists(p)) ?? null;
}

/** One-line launch failure cause plus a fix hint for the known cases (no PII). */
export function launchCause(err: unknown): string {
  const msg = String((err as Error)?.message ?? err).split('\n')[0].replace(/\s*This can occur if either.*$/, '').slice(0, 300);
  if (/could not find (chrome|chromium)|browser was not found|no executable was found|executable.*(doesn't|does not) exist|ENOENT/i.test(msg)) {
    return `${msg} — fix: \`npm run pdf:browser\` (npm skips puppeteer's postinstall unless "allowScripts" allows it), or set PUPPETEER_EXECUTABLE_PATH`;
  }
  if (/(status code|statusCode|404|ENOTFOUND|ETIMEDOUT|ECONNRESET)/.test(msg)) {
    return `${msg} — the Chromium pack download failed: check CHROMIUM_PACK_URL / network`;
  }
  return msg;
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
    name_ar?: string | null;
    code?: string | null;
    phone?: string | null;
    email?: string | null;
    company?: string | null;
    address?: string | null;
    tax_number?: string | null;
  } | null;
  business: {
    name: string;
    name_ar?: string | null;
    logo_url?: string | null;
    tax_number?: string | null;
    commercial_register?: string | null;
    phone?: string | null;
    email?: string | null;
    address?: string | null;
    bank_name?: string | null;
    bank_account_number?: string | null;
    bank_iban?: string | null;
    instapay_handle?: string | null;
    wallet_number?: string | null;
  };
  items: Array<{
    description: string;
    description_ar?: string | null;
    quantity: number;
    unit_price: number;
    line_total: number;
    position?: number;
  }>;
}

// ─── Helpers ───────────────────────────────────────────────────────────────────

const STATUS: Record<string, { en: string; ar: string; fg: string; bg: string }> = {
  draft:   { en: 'Draft',          ar: 'مسودة',        fg: '#475569', bg: '#f1f5f9' },
  sent:    { en: 'Awaiting payment', ar: 'بانتظار الدفع', fg: '#1d4ed8', bg: '#eff6ff' },
  partial: { en: 'Partly paid',    ar: 'مدفوعة جزئيًا', fg: '#b45309', bg: '#fffbeb' },
  paid:    { en: 'Paid',           ar: 'مدفوعة',       fg: '#15803d', bg: '#f0fdf4' },
  overdue: { en: 'Overdue',        ar: 'متأخرة',       fg: '#b91c1c', bg: '#fef2f2' },
  void:    { en: 'Void',           ar: 'ملغاة',        fg: '#6b7280', bg: '#f3f4f6' },
};

const money = (n: number) =>
  new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(n) || 0);

const fmtDate = (d: string | null) =>
  d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '—';

const esc = (s: unknown) =>
  String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * A logo may be embedded only if it is an https URL from our own storage (to be
 * fetched + inlined) or an already-inlined `data:image/...` URI produced by the
 * server. Anything else is dropped.
 */
const safeLogo = (url?: string | null) =>
  url &&
  (/^https:\/\/[a-z0-9-]+\.supabase\.co\/storage\/v1\/object\/public\//i.test(url) ||
    /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i.test(url))
    ? url
    : null;

// Each bilingual label renders English with Arabic beneath it, so the same PDF
// reads naturally for either audience.
const bi = (en: string, ar: string) => `<span class="en">${en}</span><span class="ar" dir="rtl">${ar}</span>`;

// ─── HTML builder ──────────────────────────────────────────────────────────────

/**
 * The VAT % to print, or null when the bill mixes rates (e.g. a 0% medicine
 * next to a 14% cream): then the VAT row shows no single percentage.
 */
export function vatPercent(inv: Pick<InvoiceRenderData['invoice'], 'subtotal' | 'discount_amount' | 'vat_rate' | 'vat_amount'>): number | null {
  const rate = Number(inv.vat_rate) || 0;
  const expected = Math.round(Math.max(0, Number(inv.subtotal) - Number(inv.discount_amount)) * rate) / 100;
  return Math.abs(expected - Number(inv.vat_amount)) < 0.011 ? rate : null;
}

export function buildHtml(d: InvoiceRenderData, fontCss = ''): string {
  const { invoice, customer, business } = d;
  const currency = esc(invoice.currency || 'EGP');
  const status = STATUS[invoice.status] ?? STATUS.sent;
  const balance = Math.max(0, Number(invoice.total) - Number(invoice.amount_paid));
  const items = [...d.items].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const logo = safeLogo(business.logo_url);

  const pay: string[] = [];
  if (business.instapay_handle) pay.push(`<div class="pay"><div class="k">${bi('InstaPay', 'إنستاباي')}</div><div class="v" dir="ltr">${esc(business.instapay_handle)}</div></div>`);
  if (business.wallet_number) pay.push(`<div class="pay"><div class="k">${bi('Mobile wallet', 'محفظة إلكترونية')}</div><div class="v" dir="ltr">${esc(business.wallet_number)}</div></div>`);
  if (business.bank_name || business.bank_iban || business.bank_account_number) {
    pay.push(`<div class="pay"><div class="k">${bi('Bank transfer', 'تحويل بنكي')}</div><div class="v" dir="auto">${[
      business.bank_name ? esc(business.bank_name) : '',
      business.bank_iban ? `IBAN ${esc(business.bank_iban)}` : '',
      business.bank_account_number ? `Acc. ${esc(business.bank_account_number)}` : '',
    ].filter(Boolean).join('<br/>')}</div></div>`);
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>${esc(invoice.invoice_number)}</title>
<style>
${fontCss}
@page { size: A4; margin: 0; }
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: 'Jakarta', 'Cairo', -apple-system, 'Segoe UI', Arial, sans-serif; font-size: 9.5pt; color: #0f172a; background: #fff; -webkit-print-color-adjust: exact; }
.ar, [dir="rtl"], .arabic { font-family: 'Cairo', 'Jakarta', sans-serif; }
.page { padding: 34px 40px 28px; min-height: 297mm; position: relative; }
.en { display: block; }
.ar { display: block; font-size: 0.86em; color: #64748b; }
/* Arabic sub-labels sit on the same side as the English label they translate. */
.label [dir="rtl"], .brand [dir="rtl"], .party [dir="rtl"], th [dir="rtl"], .pay [dir="rtl"], td [dir="rtl"] { text-align: left; }
.party .d, .party .n, td div[dir="auto"] { text-align: left; }
.num-col [dir="rtl"], .doc [dir="rtl"] { text-align: right; }
.top { display: flex; justify-content: space-between; align-items: flex-start; gap: 24px; }
.brand { display: flex; gap: 14px; align-items: center; max-width: 60%; }
.brand img { max-height: 56px; max-width: 140px; object-fit: contain; }
.brand .name { font-size: 15pt; font-weight: 700; line-height: 1.2; }
.brand .name-ar { font-family: 'Cairo', sans-serif; font-size: 11pt; color: #334155; }
.brand .meta { font-size: 8pt; color: #64748b; margin-top: 3px; line-height: 1.5; }
.doc { text-align: right; }
.doc .title { font-size: 20pt; font-weight: 700; letter-spacing: -0.5px; }
.doc .title-ar { font-family: 'Cairo', sans-serif; font-size: 11pt; color: #64748b; }
.doc .num { font-size: 10pt; font-weight: 700; margin-top: 6px; }
.badge { display: inline-block; margin-top: 8px; padding: 3px 10px; border-radius: 999px; font-size: 8pt; font-weight: 700; color: ${status.fg}; background: ${status.bg}; }
.rule { height: 1px; background: #e2e8f0; margin: 22px 0; }
.grid { display: grid; grid-template-columns: 1.3fr 1fr; gap: 24px; }
.label { font-size: 7.5pt; font-weight: 700; letter-spacing: 0.6px; text-transform: uppercase; color: #64748b; margin-bottom: 6px; }
.label .ar { text-transform: none; letter-spacing: 0; font-weight: 400; }
.party .n { font-size: 11pt; font-weight: 700; }
.party .d { font-size: 8.5pt; color: #475569; margin-top: 2px; }
.dates { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.dates .v { font-size: 10pt; font-weight: 700; }
table { width: 100%; border-collapse: collapse; margin-top: 4px; }
th { text-align: left; font-size: 7.5pt; font-weight: 700; color: #64748b; padding: 8px 8px; border-bottom: 1.5px solid #0f172a; vertical-align: bottom; }
th .ar { font-weight: 400; }
td { padding: 9px 8px; border-bottom: 1px solid #f1f5f9; vertical-align: top; font-size: 9pt; }
.num-col { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
td .desc-ar { font-family: 'Cairo', sans-serif; color: #64748b; font-size: 8.5pt; }
.totals { margin-top: 16px; margin-left: auto; width: 48%; }
.row { display: flex; justify-content: space-between; padding: 4px 0; font-size: 9pt; }
.row .k .ar { display: inline; margin-left: 6px; }
.row.total { border-top: 1.5px solid #0f172a; margin-top: 6px; padding-top: 8px; font-size: 11pt; font-weight: 700; }
.row.balance { background: #0f172a; color: #fff; padding: 9px 12px; border-radius: 8px; margin-top: 10px; font-size: 11.5pt; font-weight: 700; }
.row.balance .ar { color: #cbd5e1; }
.box { margin-top: 22px; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px 16px; }
.pays { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; }
.pay .k { font-size: 7.5pt; font-weight: 700; color: #64748b; margin-bottom: 3px; }
.pay .v { font-size: 9pt; font-weight: 600; word-break: break-word; }
.notes { white-space: pre-wrap; font-size: 9pt; color: #334155; line-height: 1.5; }
.foot { position: absolute; left: 40px; right: 40px; bottom: 22px; display: flex; justify-content: space-between; font-size: 7.5pt; color: #94a3b8; }
.foot b { color: #0f766e; }
</style>
</head>
<body>
<div class="page">
  <div class="top">
    <div class="brand">
      ${logo ? `<img src="${esc(logo)}" alt="" />` : ''}
      <div>
        <div class="name" dir="auto">${esc(business.name)}</div>
        ${business.name_ar && business.name_ar !== business.name ? `<div class="name-ar" dir="rtl">${esc(business.name_ar)}</div>` : ''}
        <div class="meta" dir="auto">
          ${[business.address, business.phone, business.email].filter(Boolean).map(esc).join(' · ')}
          ${business.tax_number ? `<br/>Tax ID ${esc(business.tax_number)}` : ''}${business.commercial_register ? ` · CR ${esc(business.commercial_register)}` : ''}
        </div>
      </div>
    </div>
    <div class="doc">
      <div class="title">Invoice</div>
      <div class="title-ar" dir="rtl">فاتورة</div>
      <div class="num">${esc(invoice.invoice_number)}</div>
      <div class="badge">${status.en} · <span dir="rtl" class="arabic">${status.ar}</span></div>
    </div>
  </div>

  <div class="rule"></div>

  <div class="grid">
    <div class="party">
      <div class="label">${bi('Billed to', 'إلى')}</div>
      ${customer ? `
        <div class="n" dir="auto">${esc(customer.company || customer.name)}</div>
        ${customer.company && customer.name && customer.company !== customer.name ? `<div class="d" dir="auto">${esc(customer.name)}</div>` : ''}
        ${customer.name_ar ? `<div class="d" dir="rtl">${esc(customer.name_ar)}</div>` : ''}
        ${customer.address ? `<div class="d" dir="auto">${esc(customer.address)}</div>` : ''}
        ${[customer.phone, customer.email].filter(Boolean).length ? `<div class="d" dir="ltr">${[customer.phone, customer.email].filter(Boolean).map(esc).join(' · ')}</div>` : ''}
        ${customer.tax_number ? `<div class="d">Tax ID ${esc(customer.tax_number)}</div>` : ''}
      ` : `<div class="d">—</div>`}
    </div>
    <div class="dates">
      <div><div class="label">${bi('Issue date', 'تاريخ الإصدار')}</div><div class="v">${fmtDate(invoice.issue_date)}</div></div>
      <div><div class="label">${bi('Due date', 'تاريخ الاستحقاق')}</div><div class="v">${fmtDate(invoice.due_date)}</div></div>
      <div><div class="label">${bi('Currency', 'العملة')}</div><div class="v">${currency}</div></div>
      <div><div class="label">${bi('Balance due', 'المبلغ المستحق')}</div><div class="v">${money(balance)} ${currency}</div></div>
    </div>
  </div>

  <div class="rule"></div>

  <table>
    <thead>
      <tr>
        <th style="width:5%">#</th>
        <th>${bi('Description', 'الوصف')}</th>
        <th class="num-col" style="width:11%">${bi('Qty', 'الكمية')}</th>
        <th class="num-col" style="width:18%">${bi('Unit price', 'سعر الوحدة')}</th>
        <th class="num-col" style="width:18%">${bi('Amount', 'المبلغ')}</th>
      </tr>
    </thead>
    <tbody>
      ${items.map((it, i) => `
      <tr>
        <td style="color:#94a3b8">${i + 1}</td>
        <td><div dir="auto">${esc(it.description)}</div>${it.description_ar ? `<div class="desc-ar" dir="rtl">${esc(it.description_ar)}</div>` : ''}</td>
        <td class="num-col">${Number(it.quantity).toLocaleString('en-US', { maximumFractionDigits: 3 })}</td>
        <td class="num-col">${money(it.unit_price)}</td>
        <td class="num-col">${money(it.line_total)}</td>
      </tr>`).join('')}
    </tbody>
  </table>

  <div class="totals">
    <div class="row"><span class="k">Subtotal<span class="ar">المجموع</span></span><span>${money(invoice.subtotal)}</span></div>
    ${Number(invoice.discount_amount) > 0 ? `<div class="row"><span class="k">Discount<span class="ar">الخصم</span></span><span>−${money(invoice.discount_amount)}</span></div>` : ''}
    ${Number(invoice.vat_rate) > 0 || Number(invoice.vat_amount) > 0 ? `<div class="row"><span class="k">VAT${vatPercent(invoice) == null ? '' : ` ${vatPercent(invoice)}%`}<span class="ar">ضريبة القيمة المضافة</span></span><span>${money(invoice.vat_amount)}</span></div>` : ''}
    <div class="row total"><span class="k">Total<span class="ar">الإجمالي</span></span><span>${money(invoice.total)} ${currency}</span></div>
    ${Number(invoice.amount_paid) > 0 ? `<div class="row"><span class="k">Paid<span class="ar">المدفوع</span></span><span>−${money(invoice.amount_paid)}</span></div>` : ''}
    ${invoice.status !== 'void' ? `<div class="row balance"><span class="k">${balance > 0 ? 'Balance due' : 'Paid in full'}<span class="ar">${balance > 0 ? 'المستحق' : 'مدفوعة بالكامل'}</span></span><span>${money(balance)} ${currency}</span></div>` : ''}
  </div>

  ${pay.length && balance > 0 && invoice.status !== 'void' ? `
  <div class="box">
    <div class="label">${bi('How to pay', 'طرق الدفع')}</div>
    <div class="pays">${pay.join('')}</div>
  </div>` : ''}

  ${invoice.notes ? `
  <div class="box">
    <div class="label">${bi('Notes', 'ملاحظات')}</div>
    <div class="notes" dir="auto">${esc(invoice.notes)}</div>
  </div>` : ''}

  <div class="foot">
    <span>${esc(invoice.invoice_number)} · ${esc(business.name)}</span>
    <span>Created with <b>Raqimo</b> · رقيمو</span>
  </div>
</div>
</body>
</html>`;
}

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { InvoiceRenderData, launchCause, resolvePackUrl, systemChrome } from './invoice-pdf.service';

// ─── Pure launch helpers (always run) ─────────────────────────────────────────

describe('invoice PDF launch helpers', () => {
  const rel = 'https://github.com/Sparticuz/chromium/releases/download';

  it('defaults the pack to the installed @sparticuz/chromium-min version', () => {
    expect(resolvePackUrl(undefined, '158.0.1').url).toBe(`${rel}/v158.0.1/chromium-v158.0.1-pack.x64.tar`);
    expect(resolvePackUrl('', '158.0.1', 'arm64').url).toBe(`${rel}/v158.0.1/chromium-v158.0.1-pack.arm64.tar`);
  });
  it('replaces a CHROMIUM_PACK_URL for another Chromium version, and says why', () => {
    const r = resolvePackUrl(`${rel}/v153.0.0/chromium-v153.0.0-pack.x64.tar`, '158.0.1');
    expect(r.url).toBe(`${rel}/v158.0.1/chromium-v158.0.1-pack.x64.tar`);
    expect(r.note).toMatch(/v153\.0\.0.*v158\.0\.1/);
  });
  it('keeps a matching or self-hosted pack URL and fixes the pre-v153 asset name', () => {
    expect(resolvePackUrl(`${rel}/v158.0.1/chromium-v158.0.1-pack.tar`, '158.0.1').url).toBe(`${rel}/v158.0.1/chromium-v158.0.1-pack.x64.tar`);
    expect(resolvePackUrl('https://cdn.example.com/chromium-pack.x64.tar', '158.0.1')).toEqual({ url: 'https://cdn.example.com/chromium-pack.x64.tar' });
  });
  it('logs an actionable cause for a missing browser, first line only', () => {
    const c = launchCause(new Error('Could not find Chrome (ver. 158.0.8127.88). This can occur if either\n 1. you did not …'));
    expect(c).toContain('Could not find Chrome (ver. 158.0.8127.88).');
    expect(c).toContain('npm run pdf:browser');
    expect(c).not.toContain('\n');
  });
  it('finds a system browser only where one exists', () => {
    expect(systemChrome('darwin', (p) => p.includes('Google Chrome.app'))).toContain('Google Chrome');
    expect(systemChrome('linux', (p) => p === '/usr/bin/chromium')).toBe('/usr/bin/chromium');
    expect(systemChrome('win32', () => true)).toBeNull();
  });
});

// ─── Real render (needs a Chromium) ───────────────────────────────────────────
// Runs wherever puppeteer's Chrome was installed (local dev: `npm ci` runs
// puppeteer's postinstall, allowed in package.json "allowScripts"; or
// `npm run pdf:browser`). SKIPPED where the download is disabled on purpose —
// CI and Vercel set PUPPETEER_SKIP_DOWNLOAD=true — unless PDF_RENDER_TEST=1.
// PDF_RENDER_TEST=0 skips it anywhere.
const runRender =
  process.env.PDF_RENDER_TEST === '1' || (!process.env.PUPPETEER_SKIP_DOWNLOAD && process.env.PDF_RENDER_TEST !== '0');
if (!runRender) {
  // eslint-disable-next-line no-console
  console.warn('invoice-pdf.render.spec: real PDF render SKIPPED (PUPPETEER_SKIP_DOWNLOAD set or PDF_RENDER_TEST=0; set PDF_RENDER_TEST=1 to force).');
}

/** ToUnicode mappings of the embedded Cairo fonts (Identity-H, as Chromium/Skia writes them). */
function cairoUnicode(pdf: Buffer): string[] {
  const s = pdf.toString('latin1');
  const out: string[] = [];
  for (const m of s.matchAll(/\/BaseFont\s*\/[A-Z]{6}\+Cairo[^\s/]*[^>]*?\/ToUnicode\s*(\d+) 0 R/g)) {
    const obj = new RegExp(`(?:^|\\s)${m[1]} 0 obj\\s*<<[\\s\\S]*?>>\\s*stream\\r?\\n`).exec(s);
    if (!obj) continue;
    const start = obj.index + obj[0].length;
    const cmap = inflateSync(pdf.subarray(start, s.indexOf('endstream', start))).toString('latin1');
    for (const sec of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))
      for (const e of sec[1].matchAll(/<[0-9A-Fa-f]+>\s*<([0-9A-Fa-f]+)>/g)) out.push(e[1]);
    for (const sec of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g))
      for (const e of sec[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
        const a = parseInt(e[1], 16), z = parseInt(e[2], 16), u = parseInt(e[3], 16);
        for (let g = a; g <= z; g++) out.push((u + g - a).toString(16));
      }
  }
  return out;
}
/** Arabic Presentation Forms (initial/medial/final glyphs): present only when the text was shaped. */
const presentationForms = (pdf: Buffer) =>
  cairoUnicode(pdf).filter((u) => {
    const c = parseInt(u.slice(0, 4), 16);
    return (c >= 0xfb50 && c <= 0xfdff) || (c >= 0xfe70 && c <= 0xfeff);
  }).length;

const arabicInvoice: InvoiceRenderData = {
  invoice: {
    invoice_number: 'INV-2026-0042', status: 'sent', currency: 'EGP', issue_date: '2026-12-01', due_date: '2026-12-15',
    subtotal: 1500, discount_amount: 0, vat_rate: 14, vat_amount: 210, total: 1710, amount_paid: 0, notes: 'شكراً لتعاملكم معنا',
  },
  customer: { name: 'Mohamed Ali', name_ar: 'محمد علي', phone: '+201000000000' },
  business: { name: 'Raqimo Test Shop', name_ar: 'متجر رقيمو التجريبي', logo_url: null },
  items: [{ description: 'Consulting', description_ar: 'استشارة محاسبية', quantity: 1, unit_price: 1500, line_total: 1500, position: 0 }],
};

// Jest's CommonJS runtime cannot load the ESM-only `puppeteer`, so the REAL
// InvoicePdfService renders in a child process (tsx): test/support/render-pdf.ts.
(runRender ? describe : describe.skip)('invoice PDF render (headless Chromium)', () => {
  const root = resolve(__dirname, '../../..');
  const word = 'محمد يتعلم';
  let dir = '';
  let result: { invoiceMs: number } = { invoiceMs: 0 };
  const read = (f: string) => readFileSync(join(dir, f));

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'raqimo-pdf-'));
    // Control texts: joined Arabic, and the same letters with ZERO WIDTH NON-JOINER
    // between them (forbids joining, so only isolated/nominal glyphs).
    writeFileSync(join(dir, 'job.json'), JSON.stringify({ invoice: arabicInvoice, texts: [word, [...word].join('\u200c')] }));
    const stdout = execFileSync(join(root, 'node_modules/.bin/tsx'), ['test/support/render-pdf.ts', join(dir, 'job.json'), dir], {
      cwd: root, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'inherit'],
    });
    result = JSON.parse(stdout.trim().split('\n').pop()!);
  }, 150_000);
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it('renders an Arabic invoice to a real PDF over 10 KB within 10 s', () => {
    const pdf = read('invoice.pdf');
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(10 * 1024);
    expect(pdf.toString('latin1')).toMatch(/\/BaseFont\s*\/[A-Z]{6}\+Cairo/); // Arabic font embedded, not a fallback
    expect(result.invoiceMs).toBeLessThan(10_000);
  });
  it('shapes the Arabic text (joined initial/medial/final forms)', () => {
    expect(presentationForms(read('invoice.pdf'))).toBeGreaterThan(5);
  });
  it('the shaping check tells joined from unjoined Arabic (control)', () => {
    expect(presentationForms(read('text-0.pdf'))).toBeGreaterThan(3);
    expect(presentationForms(read('text-1.pdf'))).toBe(0);
  });
});

/**
 * HTML → readable text, without a DOM or a new dependency. Good enough for a
 * business's marketing pages: drop non-content elements, turn block tags into
 * line breaks, strip the rest, decode entities. The output is UNTRUSTED data —
 * it is stored as knowledge and later shown to the model wrapped as data.
 */

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', middot: '·', bull: '•', copy: '©', reg: '®', trade: '™',
  times: '×', rarr: '→', larr: '←', laquo: '«', raquo: '»', euro: '€', pound: '£', zwnj: '', zwj: '', lrm: '', rlm: '',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return '';
      return String.fromCodePoint(n);
    }
    const v = NAMED[e.toLowerCase()];
    return v ?? m;
  });
}

const DROP = /<(script|style|noscript|svg|template|iframe|object|canvas|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const BLOCK = /<\/?(p|div|section|article|header|footer|main|aside|nav|li|ul|ol|tr|table|h[1-6]|br|hr|blockquote|pre|dd|dt|dl|figcaption|summary|details|form|label|option)\b[^>]*>/gi;

export interface ExtractedPage { title: string; description: string; text: string; links: string[]; noindex: boolean }

function attr(tag: string, name: string): string | null {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? '') : null;
}

export function extractPage(html: string): ExtractedPage {
  const titleM = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = clean(decodeEntities((titleM?.[1] ?? '').replace(/<[^>]+>/g, ''))).slice(0, 300);
  let description = '';
  let noindex = false;
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const name = (attr(m[0], 'name') ?? attr(m[0], 'property') ?? '').toLowerCase();
    const content = attr(m[0], 'content') ?? '';
    if (!description && (name === 'description' || name === 'og:description')) description = clean(content).slice(0, 600);
    if (name === 'robots' && /noindex/i.test(content)) noindex = true;
  }
  const links: string[] = [];
  for (const m of html.matchAll(/<a\b[^>]*>/gi)) {
    const href = attr(m[0], 'href');
    if (href) links.push(href);
  }
  const body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(DROP, ' ')
    .replace(BLOCK, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decodeEntities(body)
    .split('\n')
    .map(clean)
    .filter((l) => l.length > 1)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
  return { title, description, text, links, noindex };
}

function clean(s: string): string {
  return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').replace(/[ \t\u00a0]+/g, ' ').trim();
}

/** Same-origin, crawlable page links (no fragments, no assets, no auth/app areas). */
export function sameOriginLinks(links: string[], base: URL): string[] {
  const out = new Set<string>();
  for (const href of links) {
    if (/^(mailto|tel|javascript|data|whatsapp|sms):/i.test(href.trim())) continue;
    let u: URL;
    try { u = new URL(href, base); } catch { continue; }
    if (u.origin !== base.origin) continue; // the page's own origin (after any www redirect)
    u.hash = '';
    if (/\.(png|jpe?g|gif|webp|svg|ico|pdf|zip|mp4|mp3|webm|css|js|json|xml|woff2?|ttf)$/i.test(u.pathname)) continue;
    if (/^\/(app|auth|api|login|signin|signup|register|logout|admin)(\/|$)/i.test(u.pathname)) continue;
    out.add(u.toString());
  }
  return [...out];
}

export interface Chunk { title: string; content: string }

/** Splits page text into ~maxChars chunks on paragraph / line boundaries. */
export function chunkText(title: string, text: string, maxChars = 1500): Chunk[] {
  const parts = text.split(/\n+/);
  const chunks: Chunk[] = [];
  let cur = '';
  const push = () => { if (cur.trim().length >= 40) chunks.push({ title, content: cur.trim() }); cur = ''; };
  for (const p of parts) {
    if (p.length > maxChars) {
      push();
      for (let i = 0; i < p.length; i += maxChars) { cur = p.slice(i, i + maxChars); push(); }
      continue;
    }
    if (cur.length + p.length + 1 > maxChars) push();
    cur += (cur ? '\n' : '') + p;
  }
  push();
  return chunks.map((c, i) => ({ title: chunks.length > 1 ? `${title} (${i + 1}/${chunks.length})` : title, content: c.content }));
}

/** Rough kind from the URL path / title — helps the agent pick prices and policies. */
export function guessKind(url: string, title: string): 'page' | 'product' | 'faq' | 'policy' {
  const s = `${new URL(url).pathname} ${title}`.toLowerCase();
  if (/faq|questions|help|الأسئلة|اسئلة/.test(s)) return 'faq';
  if (/privacy|terms|refund|policy|cookie|legal|الخصوصية|الشروط|سياسة/.test(s)) return 'policy';
  if (/pricing|price|plans?|product|services?|shop|store|الأسعار|اسعار|الباقات|خدمات|منتجات/.test(s)) return 'product';
  return 'page';
}

import { chunkText, extractPage, guessKind, sameOriginLinks } from './html-text';
import { parseRobots, robotsAllows, RobotsRules } from './robots';
import { assertSafeUrl, safeFetch, SafeFetchOptions } from './safe-fetch';

export const MAX_PAGES = 15;
const MAX_CHUNKS = 200;
const CRAWL_BUDGET_MS = 120_000;

export interface KnowledgeChunk { source_url: string; kind: 'page' | 'product' | 'faq' | 'policy'; title: string; content: string }
export interface CrawlResult { pages: number; skipped: { url: string; reason: string }[]; chunks: KnowledgeChunk[] }

export interface CrawlOptions extends SafeFetchOptions { maxPages?: number; budgetMs?: number; fetcher?: typeof safeFetch }

/**
 * Breadth-first crawl of ONE origin, starting at `start`: honours robots.txt, never leaves the origin,
 * at most `maxPages` (<= 15) HTML pages. Each fetch is SSRF-guarded by safeFetch.
 */
export async function crawlSite(start: string, opts: CrawlOptions = {}): Promise<CrawlResult> {
  const fetcher = opts.fetcher ?? safeFetch;
  const maxPages = Math.min(opts.maxPages ?? MAX_PAGES, MAX_PAGES);
  const deadline = Date.now() + (opts.budgetMs ?? CRAWL_BUDGET_MS);
  const first = assertSafeUrl(start);

  let rules: RobotsRules = { allow: [], disallow: [] };
  try {
    const r = await fetcher(`${first.origin}/robots.txt`, { ...opts, accept: 'text/plain' });
    if (r.status >= 200 && r.status < 300 && !/html/.test(r.contentType)) rules = parseRobots(r.body);
    // 4xx → no robots file → everything allowed (RFC 9309 §2.3.1.3). 5xx/unreachable handled below.
    else if (r.status >= 500) rules = { allow: [], disallow: ['/'] };
  } catch { /* robots unreachable: treat like 4xx only for the start page's own fetch errors to surface */ }

  const queue: string[] = [first.toString()];
  const seen = new Set<string>(queue);
  const skipped: CrawlResult['skipped'] = [];
  const chunks: KnowledgeChunk[] = [];
  let pages = 0;

  while (queue.length && pages < maxPages && Date.now() < deadline) {
    const url = queue.shift()!;
    const u = new URL(url);
    if (!robotsAllows(rules, `${u.pathname}${u.search}`)) { skipped.push({ url, reason: 'robots' }); continue; }
    let res;
    try { res = await fetcher(url, opts); } catch (e) {
      skipped.push({ url, reason: (e as { code?: string }).code ?? 'fetch_failed' });
      if (url === first.toString()) throw e;
      continue;
    }
    if (res.status < 200 || res.status >= 300) { skipped.push({ url, reason: `http_${res.status}` }); continue; }
    if (!/text\/html|application\/xhtml/.test(res.contentType)) { skipped.push({ url, reason: 'not_html' }); continue; }
    pages++;
    const page = extractPage(res.body);
    const title = page.title || u.pathname;
    if (!page.noindex) {
      const text = [page.description, page.text].filter(Boolean).join('\n');
      const kind = guessKind(res.url, title);
      for (const c of chunkText(title, text)) {
        if (chunks.length >= MAX_CHUNKS) break;
        chunks.push({ source_url: res.url, kind, title: c.title.slice(0, 300), content: c.content });
      }
    } else skipped.push({ url, reason: 'noindex' });
    for (const link of sameOriginLinks(page.links, new URL(res.url))) {
      if (seen.size >= maxPages * 6) break;
      if (!seen.has(link)) { seen.add(link); queue.push(link); }
    }
  }
  return { pages, skipped, chunks };
}

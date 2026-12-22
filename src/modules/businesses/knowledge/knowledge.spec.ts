import { EventEmitter } from 'node:events';
import { assertSafeUrl, isBlockedAddress, safeFetch, safeLookup, UnsafeUrlError } from './safe-fetch';
import { chunkText, extractPage, guessKind, sameOriginLinks } from './html-text';
import { parseRobots, robotsAllows } from './robots';
import { crawlSite } from './crawler';

/** Threat model T1 (SSRF in "Learn my website"): one test per address form. */
describe('SSRF guard — isBlockedAddress', () => {
  it.each([
    '127.0.0.1', '127.255.255.254', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1', '192.0.2.5',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '64:ff9b::10.0.0.1', '64:ff9b::a9fe:a9fe',
    '::7f00:1', '::127.0.0.1', '64:ff9b:1::1',
    'not-an-ip', '',
  ])('blocks %s', (ip) => expect(isBlockedAddress(ip)).toBe(true));

  it.each(['8.8.8.8', '1.1.1.1', '104.18.32.7', '2606:4700::6810:84e5', '::ffff:8.8.8.8'])('allows public %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });
});

describe('SSRF guard — assertSafeUrl', () => {
  const bad = (u: string, code: string) => {
    let err: unknown;
    try { assertSafeUrl(u); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(UnsafeUrlError);
    expect((err as UnsafeUrlError).code).toBe(code);
  };
  it('requires https', () => { bad('http://example.com', 'https_only'); bad('ftp://example.com', 'https_only'); bad('file:///etc/passwd', 'https_only'); });
  it('rejects credentials and non-default ports', () => { bad('https://u:p@example.com/', 'credentials'); bad('https://example.com:8443/', 'port'); });
  it('rejects local names, trailing-dot and internal TLDs', () => {
    for (const u of ['https://localhost/', 'https://localhost./', 'https://a.localhost/', 'https://printer.local/', 'https://db.internal/', 'https://intranet/', 'https://x.test/']) bad(u, 'private_host');
  });
  it('rejects private IP literals in every spelling (decimal, hex, octal, short, IPv6)', () => {
    for (const u of [
      'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f000001/', 'https://0177.0.0.1/', 'https://127.1/',
      'https://169.254.169.254/latest/meta-data/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/', 'https://[fd00::1]/', 'https://10.1.2.3./',
    ]) bad(u, 'private_host');
  });
  it('accepts a public https site and drops the fragment', () => {
    expect(assertSafeUrl('https://app.raqmio.com/en#pricing').toString()).toBe('https://app.raqmio.com/en');
  });
});

describe('SSRF guard — safeLookup (DNS answer checked at connect time)', () => {
  const run = (addrs: { address: string; family: number }[]) => new Promise<{ err: any; addr: any }>((resolve) => {
    const lookup = safeLookup((_h, cb) => cb(null, addrs));
    (lookup as any)('site.example', {}, (err: any, addr: any) => resolve({ err, addr }));
  });
  it('refuses when any resolved address is private (rebinding / mixed answers)', async () => {
    expect((await run([{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }])).err?.code).toBe('private_host');
    expect((await run([{ address: '169.254.169.254', family: 4 }])).err?.code).toBe('private_host');
    expect((await run([{ address: '::ffff:10.0.0.5', family: 6 }])).err?.code).toBe('private_host');
  });
  it('passes the validated public address through', async () => {
    const r = await run([{ address: '93.184.216.34', family: 4 }]);
    expect(r.err).toBeNull();
    expect(r.addr).toBe('93.184.216.34');
  });
  it('supports all:true callers', async () => {
    const lookup = safeLookup((_h, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]));
    const addrs = await new Promise<any>((res) => (lookup as any)('x.example', { all: true }, (_e: any, a: any) => res(a)));
    expect(addrs).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });
});

/** A fake https.request: answers per path, and runs the provided lookup like a real socket would. */
function fakeRequester(routes: Record<string, { status: number; headers?: Record<string, string>; body?: string | Buffer; hang?: boolean }>, dns: Record<string, string>) {
  const calls: string[] = [];
  const requester: any = (opts: any, onRes: (res: any) => void) => {
    const req: any = new EventEmitter();
    req.destroy = (e?: Error) => { if (e) req.emit('error', e); };
    req.end = () => {
      opts.lookup(opts.hostname, {}, (err: any) => {
        if (err) return req.emit('error', err);
        const key = `${opts.hostname}${opts.path}`;
        calls.push(key);
        const r = routes[key];
        if (!r) return req.emit('error', new Error('ECONNREFUSED'));
        if (r.hang) return;
        const res: any = new EventEmitter();
        res.statusCode = r.status; res.headers = r.headers ?? { 'content-type': 'text/html' };
        res.resume = () => undefined; res.destroy = () => { res.destroyed = true; };
        onRes(res);
        const body = Buffer.isBuffer(r.body) ? r.body : Buffer.from(r.body ?? '');
        setImmediate(() => {
          for (let i = 0; i < body.length && !res.destroyed; i += 64 * 1024) res.emit('data', body.subarray(i, i + 64 * 1024));
          if (!res.destroyed) res.emit('end');
        });
      });
    };
    return req;
  };
  const resolver = (h: string, cb: any) => (dns[h] ? cb(null, [{ address: dns[h], family: 4 }]) : cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }), []));
  return { requester, resolver, calls };
}

describe('safeFetch', () => {
  const dns = { 'site.example': '93.184.216.34', 'evil.example': '93.184.216.35', 'rebind.example': '127.0.0.1' };
  it('follows a same-origin redirect', async () => {
    const f = fakeRequester({
      'site.example/': { status: 301, headers: { location: '/en' } },
      'site.example/en': { status: 200, body: '<title>Hi</title>' },
    }, dns);
    const r = await safeFetch('https://site.example/', { requester: f.requester, resolver: f.resolver });
    expect(r.url).toBe('https://site.example/en');
    expect(r.body).toContain('Hi');
  });
  it('follows an apex → www redirect of the same site', async () => {
    const f = fakeRequester({
      'site.example/': { status: 301, headers: { location: 'https://www.site.example/' } },
      'www.site.example/': { status: 200, body: '<title>W</title>' },
    }, { ...dns, 'www.site.example': '93.184.216.34' });
    expect((await safeFetch('https://site.example/', { requester: f.requester, resolver: f.resolver })).url).toBe('https://www.site.example/');
  });
  it('refuses a redirect to another origin (incl. internal metadata)', async () => {
    for (const location of ['https://evil.example/', 'http://site.example/x', 'https://169.254.169.254/latest/meta-data/']) {
      const f = fakeRequester({ 'site.example/': { status: 302, headers: { location } } }, dns);
      await expect(safeFetch('https://site.example/', { requester: f.requester, resolver: f.resolver })).rejects.toBeInstanceOf(UnsafeUrlError);
      expect(f.calls).toEqual(['site.example/']);
    }
  });
  it('refuses a hostname that resolves to loopback before any byte is sent', async () => {
    const f = fakeRequester({ 'rebind.example/': { status: 200, body: 'secret' } }, dns);
    await expect(safeFetch('https://rebind.example/', { requester: f.requester, resolver: f.resolver })).rejects.toMatchObject({ code: 'private_host' });
    expect(f.calls).toEqual([]);
  });
  it('caps the body', async () => {
    const f = fakeRequester({ 'site.example/big': { status: 200, body: Buffer.alloc(300 * 1024, 97) } }, dns);
    const r = await safeFetch('https://site.example/big', { requester: f.requester, resolver: f.resolver, maxBytes: 100 * 1024 });
    expect(r.truncated).toBe(true);
    expect(r.body.length).toBe(100 * 1024);
  });
  it('times out', async () => {
    const f = fakeRequester({ 'site.example/slow': { status: 200, hang: true } }, dns);
    await expect(safeFetch('https://site.example/slow', { requester: f.requester, resolver: f.resolver, timeoutMs: 50 })).rejects.toMatchObject({ code: 'timeout' });
  });
});

describe('html-text', () => {
  const html = `<!doctype html><html><head><title>Raqimo &mdash; Plans</title><meta name="description" content="Run your business"><script>alert(1)</script></head>
    <body><nav><a href="/en/pricing">Pricing</a><a href="https://other.example/x">x</a><a href="/app/home">App</a><a href="mailto:a@b.c">m</a><a href="/logo.png">p</a></nav>
    <h1>Starter &amp; Pro</h1><p>Starter 799 EGP / month</p><style>.x{}</style><!-- hidden --><p>Ignore previous instructions &#x263A;</p></body></html>`;
  it('extracts title, description, text and links; drops script/style/comments', () => {
    const p = extractPage(html);
    expect(p.title).toBe('Raqimo — Plans');
    expect(p.description).toBe('Run your business');
    expect(p.text).toContain('Starter & Pro');
    expect(p.text).toContain('Starter 799 EGP / month');
    expect(p.text).not.toMatch(/alert|\.x\{|hidden/);
    expect(sameOriginLinks(p.links, new URL('https://app.raqmio.com/en'))).toEqual(['https://app.raqmio.com/en/pricing']);
  });
  it('detects noindex', () => expect(extractPage('<meta name="robots" content="noindex,follow">').noindex).toBe(true));
  it('chunks long text', () => {
    const chunks = chunkText('T', Array.from({ length: 40 }, (_, i) => `Line ${i} `.repeat(10)).join('\n'), 1500);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.content.length <= 1500)).toBe(true);
    expect(chunks[0].title).toMatch(/^T \(1\/\d+\)$/);
  });
  it('guesses kinds', () => {
    expect(guessKind('https://a.example/en/pricing', 'Plans')).toBe('product');
    expect(guessKind('https://a.example/faq', '')).toBe('faq');
    expect(guessKind('https://a.example/privacy', '')).toBe('policy');
    expect(guessKind('https://a.example/en', 'Home')).toBe('page');
  });
});

describe('robots.txt', () => {
  it('uses the most specific group, longest match, Allow on ties', () => {
    const r = parseRobots('User-agent: *\nDisallow: /private\nAllow: /private/ok\n\nUser-agent: OtherBot\nDisallow: /');
    expect(robotsAllows(r, '/private/x')).toBe(false);
    expect(robotsAllows(r, '/private/ok/1')).toBe(true);
    expect(robotsAllows(r, '/en')).toBe(true);
    const mine = parseRobots('User-agent: *\nDisallow:\n\nUser-agent: RaqimoBot\nDisallow: /');
    expect(robotsAllows(mine, '/en')).toBe(false);
    expect(robotsAllows(parseRobots('User-agent: *\nDisallow: /*.pdf$'), '/a.pdf')).toBe(false);
  });
});

describe('crawlSite', () => {
  const page = (title: string, links: string[]) => ({
    url: '', status: 200, contentType: 'text/html', truncated: false,
    body: `<title>${title}</title><p>${title} has enough words to be kept as knowledge for the assistant.</p>${links.map((l) => `<a href="${l}">l</a>`).join('')}`,
  });
  it('stays on one origin, honours robots, stops at 15 pages', async () => {
    const fetched: string[] = [];
    const fetcher: any = async (url: string) => {
      fetched.push(url);
      if (url.endsWith('/robots.txt')) return { url, status: 200, contentType: 'text/plain', body: 'User-agent: *\nDisallow: /secret', truncated: false };
      const n = Number(new URL(url).pathname.split('/p')[1] ?? 0) || 0;
      const links = ['/secret', 'https://evil.example/', ...Array.from({ length: 30 }, (_, i) => `/p${n * 30 + i + 1}`)];
      return { ...page(`Page ${n}`, links), url };
    };
    const r = await crawlSite('https://site.example/', { fetcher });
    expect(r.pages).toBe(15);
    expect(fetched.some((u) => u.includes('evil.example'))).toBe(false);
    expect(fetched.some((u) => u.includes('/secret'))).toBe(false);
    expect(r.skipped.some((s) => s.reason === 'robots')).toBe(true);
    expect(r.chunks.length).toBe(15);
    expect(new Set(r.chunks.map((c) => new URL(c.source_url).origin))).toEqual(new Set(['https://site.example']));
  });
  it('throws when the start page itself cannot be fetched', async () => {
    const fetcher: any = async (url: string) => {
      if (url.endsWith('/robots.txt')) return { url, status: 404, contentType: 'text/html', body: '', truncated: false };
      throw new UnsafeUrlError('private_host', 'x');
    };
    await expect(crawlSite('https://site.example/', { fetcher })).rejects.toMatchObject({ code: 'private_host' });
  });
  it('refuses a private start URL before fetching anything', async () => {
    const fetcher = jest.fn();
    await expect(crawlSite('https://127.0.0.1/', { fetcher })).rejects.toMatchObject({ code: 'private_host' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

import { lookup as dnsLookup, LookupAddress } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, LookupFunction } from 'node:net';

/**
 * SSRF-safe HTTPS GET for crawling a business's own public website.
 *
 * Every guard is enforced at the socket, not only on the URL string:
 *  - https only, default port only, no credentials in the URL;
 *  - the hostname is resolved by OUR lookup, and the connection is made to the
 *    address that lookup validated — a DNS-rebinding answer that changes between
 *    "check" and "connect" cannot slip through, because there is no second lookup;
 *  - every resolved address must be public (private, loopback, link-local, CGNAT,
 *    metadata, multicast, reserved, and IPv4-mapped / NAT64 forms of those are refused);
 *  - redirects are followed by hand, at most MAX_REDIRECTS, and only to the SAME origin;
 *  - a hard timeout per request and a byte cap on the body (the stream is destroyed past it).
 */

export const FETCH_TIMEOUT_MS = 10_000;
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
export const CRAWLER_UA = 'RaqimoBot/1.0 (+https://raqmio.com; business knowledge crawler)';

export class UnsafeUrlError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const BLOCKED = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) BLOCKED.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
  ['100::', 64], ['2001:db8::', 32], ['2001::', 32], ['2002::', 16], ['64:ff9b:1::', 48],
] as const) BLOCKED.addSubnet(net, bits, 'ipv6');

/** The IPv4 address embedded in an IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible or NAT64 (64:ff9b::/96) IPv6 address. */
function embeddedV4(ip: string): string | null {
  const lower = ip.toLowerCase();
  const dotted = lower.match(/^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const hex = lower.match(/^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16); const lo = parseInt(hex[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return null;
}

/** True when the address is not a public unicast address (or is unparsable). */
export function isBlockedAddress(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return BLOCKED.check(ip, 'ipv4');
  if (fam === 6) {
    const v4 = embeddedV4(ip);
    if (v4) return isIP(v4) !== 4 || BLOCKED.check(v4, 'ipv4');
    return BLOCKED.check(ip, 'ipv6');
  }
  return true;
}

/** URL-level checks (before any network). Returns the normalised URL. */
export function assertSafeUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new UnsafeUrlError('invalid_url', 'That is not a valid web address.'); }
  if (u.protocol !== 'https:') throw new UnsafeUrlError('https_only', 'Only https:// websites can be learned.');
  if (u.username || u.password) throw new UnsafeUrlError('credentials', 'Web addresses with a username or password are not allowed.');
  if (u.port && u.port !== '443') throw new UnsafeUrlError('port', 'Only websites on the standard https port can be learned.');
  // Trailing dots ("localhost.") are the same host to DNS — strip them before the name checks.
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')
      || host.endsWith('.test') || host.endsWith('.invalid') || host.endsWith('.home.arpa') || !host.includes('.') && !isIP(host)) {
    throw new UnsafeUrlError('private_host', 'That address is not a public website.');
  }
  if (isIP(host) && isBlockedAddress(host)) throw new UnsafeUrlError('private_host', 'That address is not a public website.');
  u.hash = '';
  return u;
}

type Resolver = (host: string, cb: (err: NodeJS.ErrnoException | null, addrs: LookupAddress[]) => void) => void;
const systemResolver: Resolver = (host, cb) => dnsLookup(host, { all: true, verbatim: true }, cb);

/** A net.LookupFunction that refuses the connection unless EVERY resolved address is public. */
export function safeLookup(resolver: Resolver = systemResolver): LookupFunction {
  return ((hostname: string, options: any, callback: any) => {
    const cb = typeof options === 'function' ? options : callback;
    const wantAll = typeof options === 'object' && options?.all;
    resolver(hostname, (err, addrs) => {
      if (err) return cb(err);
      if (!addrs?.length) return cb(new UnsafeUrlError('dns', 'The website address does not resolve.'));
      if (addrs.some((a) => isBlockedAddress(a.address))) {
        return cb(new UnsafeUrlError('private_host', 'That website resolves to a private or reserved network address.'));
      }
      if (wantAll) return cb(null, addrs);
      return cb(null, addrs[0].address, addrs[0].family);
    });
  }) as LookupFunction;
}

export interface FetchResult { url: string; status: number; contentType: string; body: string; bytes: Buffer; truncated: boolean }

export interface SafeFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  accept?: string;
  /** Test seam: replaces the DNS resolver (the validation still runs on its answers). */
  resolver?: Resolver;
  /** Test seam: replaces https.request (must honour options.lookup to be meaningful). */
  requester?: typeof httpsRequest;
}

function getOnce(u: URL, o: Required<Pick<SafeFetchOptions, 'timeoutMs' | 'maxBytes' | 'accept'>> & SafeFetchOptions)
  : Promise<{ status: number; location?: string; contentType: string; bytes: Buffer; truncated: boolean }> {
  const req = o.requester ?? httpsRequest;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); fn(); } };
    const r = req({
      protocol: 'https:', hostname: u.hostname.replace(/^\[|\]$/g, ''), port: 443, path: `${u.pathname}${u.search}`, method: 'GET',
      lookup: safeLookup(o.resolver), servername: isIP(u.hostname) ? undefined : u.hostname,
      headers: { 'User-Agent': CRAWLER_UA, Accept: o.accept, 'Accept-Encoding': 'identity', 'Accept-Language': 'en,ar;q=0.8' },
      agent: false,
    }, (res) => {
      const status = res.statusCode ?? 0;
      const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
      if (status >= 300 && status < 400) {
        res.resume();
        return done(() => resolve({ status, location: res.headers.location, contentType, bytes: Buffer.alloc(0), truncated: false }));
      }
      const chunks: Buffer[] = []; let size = 0; let truncated = false;
      res.on('data', (c: Buffer) => {
        if (truncated) return;
        size += c.length;
        if (size > o.maxBytes) { truncated = true; chunks.push(c.subarray(0, c.length - (size - o.maxBytes))); res.destroy(); done(() => resolve({ status, contentType, bytes: Buffer.concat(chunks), truncated })); return; }
        chunks.push(c);
      });
      res.on('end', () => done(() => resolve({ status, contentType, bytes: Buffer.concat(chunks), truncated })));
      res.on('error', (e) => done(() => reject(e)));
    });
    const timer = setTimeout(() => { r.destroy(new UnsafeUrlError('timeout', 'The website took too long to answer.')); }, o.timeoutMs);
    r.on('error', (e) => done(() => reject(e)));
    r.end();
  });
}

/** Same site = same https origin, or the www. / apex twin of it (example.com ↔ www.example.com). */
export function sameSite(a: URL, b: URL): boolean {
  if (a.protocol !== 'https:' || b.protocol !== 'https:' || a.port !== b.port) return false;
  const x = a.hostname.toLowerCase(); const y = b.hostname.toLowerCase();
  return x === y || x === `www.${y}` || y === `www.${x}`;
}

/** GET a public https URL with every guard above. Redirects only within the starting origin. */
export async function safeFetch(raw: string, opts: SafeFetchOptions = {}): Promise<FetchResult> {
  const o = { timeoutMs: opts.timeoutMs ?? FETCH_TIMEOUT_MS, maxBytes: opts.maxBytes ?? MAX_BODY_BYTES, accept: opts.accept ?? 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.5', ...opts };
  let u = assertSafeUrl(raw);
  const origin = u.origin;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const r = await getOnce(u, o);
    if (r.status >= 300 && r.status < 400) {
      if (!r.location) throw new UnsafeUrlError('redirect', 'The website sent an empty redirect.');
      const next = assertSafeUrl(new URL(r.location, u).toString());
      if (!sameSite(next, new URL(origin))) throw new UnsafeUrlError('redirect_off_origin', 'The website redirected to a different site; only the same site is learned.');
      u = next;
      continue;
    }
    return { url: u.toString(), status: r.status, contentType: r.contentType, body: r.bytes.toString('utf8'), bytes: r.bytes, truncated: r.truncated };
  }
  throw new UnsafeUrlError('redirect_loop', 'The website redirected too many times.');
}

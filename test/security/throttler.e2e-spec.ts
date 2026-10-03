/**
 * Proves the production AppThrottlerGuard returns 429 past a route's @Throttle
 * limit, keyed per-caller, and that the limit is surfaced through the canonical
 * error envelope as code `too_many_requests`.
 *
 * Mirrors the real route limits the app sets (public PDF = 10/min, AI = 15/min,
 * contact/deletion = 5/min). The guard + @Throttle override mechanism is what we
 * prove here, at the exact numbers; the real routes themselves are re-exercised
 * in the Wave-2 stack-backed suite.
 */
import { Controller, Get } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule, Throttle } from '@nestjs/throttler';
import { AppThrottlerGuard } from '../../src/common/guards/app-throttler.guard';
import { bootTestApp, BootedApp } from '../support/test-http';

@Controller('rl')
class RateLimitedController {
  // Public invoice PDF in production: 10/min.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Get('pdf')
  pdf() {
    return { ok: true };
  }

  // Contact / account-deletion in production: 5/min.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Get('contact')
  contact() {
    return { ok: true };
  }
}

describe('AppThrottlerGuard → 429', () => {
  let booted: BootedApp;

  beforeAll(async () => {
    booted = await bootTestApp({
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }])],
      controllers: [RateLimitedController],
      providers: [{ provide: APP_GUARD, useClass: AppThrottlerGuard }],
    });
  });
  afterAll(async () => booted?.close());

  /** Fire n+2 sequential requests from one client IP; return the status list. */
  async function hammer(path: string, limit: number, ip: string): Promise<number[]> {
    const statuses: number[] = [];
    for (let i = 0; i < limit + 2; i++) {
      const res = await fetch(`${booted.baseUrl}/rl/${path}`, { headers: { 'x-real-ip': ip } });
      statuses.push(res.status);
    }
    return statuses;
  }

  it('allows up to the limit then 429s (public-PDF-style, limit 10)', async () => {
    const statuses = await hammer('pdf', 10, '10.0.0.1');
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect(statuses[11]).toBe(429);
  });

  it('enforces a tighter limit on another route (contact-style, limit 5)', async () => {
    const statuses = await hammer('contact', 5, '10.0.0.2');
    expect(statuses.slice(0, 5).every((s) => s === 200)).toBe(true);
    expect(statuses[5]).toBe(429);
  });

  it('keys the bucket per-caller: a different IP is not throttled by another IP', async () => {
    await hammer('contact', 5, '10.0.0.3'); // exhaust IP .3
    const fresh = await fetch(`${booted.baseUrl}/rl/contact`, { headers: { 'x-real-ip': '10.0.0.4' } });
    expect(fresh.status).toBe(200);
  });

  it('surfaces the 429 through the canonical envelope (code too_many_requests)', async () => {
    const ip = '10.0.0.5';
    let body: any;
    for (let i = 0; i < 7; i++) {
      const res = await fetch(`${booted.baseUrl}/rl/contact`, { headers: { 'x-real-ip': ip } });
      if (res.status === 429) {
        body = await res.json();
        break;
      }
    }
    expect(body).toBeDefined();
    expect(body.statusCode).toBe(429);
    expect(body.code).toBe('too_many_requests');
    expect(body.requestId).toBeTruthy();
  });
});

import { FREE_MONTHLY_LIMIT, monthlyWindowStart } from './free-limit';

describe('monthlyWindowStart (free-plan rolling window)', () => {
  it('anchors to the join day within the current month', () => {
    // Joined on the 15th; "now" is later the same month → window opened on the 15th.
    const start = monthlyWindowStart('2026-03-15T10:00:00Z', '2026-09-22T12:00:00Z');
    expect(start.toISOString()).toBe('2026-09-15T10:00:00.000Z');
  });

  it('steps back a month when the anniversary has not arrived yet this month', () => {
    // Joined on the 25th; "now" is the 10th → the current window opened last month.
    const start = monthlyWindowStart('2026-01-25T00:00:00Z', '2026-09-10T00:00:00Z');
    expect(start.toISOString()).toBe('2026-08-25T00:00:00.000Z');
  });

  it('mid-window (before this month\'s anniversary) still points at the previous open', () => {
    // Joined Jan 31; on Feb 15 the Feb anniversary (the 28th) has not arrived, so
    // the current window is still the one that opened Jan 31.
    const start = monthlyWindowStart('2026-01-31T00:00:00Z', '2026-02-15T00:00:00Z');
    expect(start.toISOString()).toBe('2026-01-31T00:00:00.000Z');
  });

  it('clamps the anniversary day in a short month', () => {
    // Joined Jan 31; by Mar 1 the most recent anniversary was Feb 28 (2026 is not
    // a leap year) — the day is clamped, never rolled into March.
    const start = monthlyWindowStart('2026-01-31T00:00:00Z', '2026-03-01T00:00:00Z');
    expect(start.toISOString()).toBe('2026-02-28T00:00:00.000Z');
  });

  it('returns the join instant itself during the first month', () => {
    const start = monthlyWindowStart('2026-09-05T08:30:00Z', '2026-09-20T08:30:00Z');
    expect(start.toISOString()).toBe('2026-09-05T08:30:00.000Z');
  });

  it('opens exactly on the anniversary instant', () => {
    const start = monthlyWindowStart('2026-06-12T09:00:00Z', '2026-09-12T09:00:00Z');
    expect(start.toISOString()).toBe('2026-09-12T09:00:00.000Z');
  });

  it('exposes the documented limit of 10', () => {
    expect(FREE_MONTHLY_LIMIT).toBe(10);
  });
});

// The service counts invoices created at/after monthlyWindowStart; this models the
// "11th in a month is blocked, a new month allows again" behaviour end-to-end.
describe('free-limit gating (window + count model)', () => {
  const joinedAt = '2026-01-10T00:00:00Z';
  const limit = FREE_MONTHLY_LIMIT;

  const countInWindow = (invoiceDatesISO: string[], nowISO: string) => {
    const start = monthlyWindowStart(joinedAt, nowISO).getTime();
    return invoiceDatesISO.filter((d) => new Date(d).getTime() >= start).length;
  };

  it('blocks the 11th invoice inside the same window', () => {
    const now = '2026-09-20T00:00:00Z'; // window opened 2026-09-10
    // 10 invoices, all created after the 10th → at the cap.
    const tenAfter = ['11', '12', '13', '14', '15', '16', '17', '18', '19', '20'].map(
      (d) => `2026-09-${d}T00:00:00Z`,
    );
    expect(countInWindow(tenAfter, now)).toBe(10);
    expect(countInWindow(tenAfter, now) >= limit).toBe(true); // an 11th would be blocked
  });

  it('allows again once a new monthly window opens', () => {
    // Same 10 invoices from September; now it is October → they fall outside the
    // October window (opened 2026-10-10), so the count resets to 0.
    const septInvoices = ['11', '12', '13', '14', '15', '16', '17', '18', '19', '20'].map(
      (d) => `2026-09-${d}T00:00:00Z`,
    );
    const nowOctober = '2026-10-15T00:00:00Z';
    expect(countInWindow(septInvoices, nowOctober)).toBe(0);
    expect(countInWindow(septInvoices, nowOctober) < limit).toBe(true); // allowed
  });
});

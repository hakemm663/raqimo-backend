/**
 * Free-plan invoice cap: 10 invoices per rolling month, measured from the
 * business's join (created_at) anniversary — matching the site's Free-plan copy
 * ("10 invoices/month, resets on your join-date anniversary"). A business that
 * joined on the 15th gets a fresh 10 on the 15th of each month.
 *
 * Kept as a pure function (no DB, no clock) so the window maths is unit-testable
 * and can never drift from what the UI promises.
 */

export const FREE_MONTHLY_LIMIT = 10;

/** Add `n` calendar months to a UTC date, clamping the day so e.g. Jan 31 + 1
 *  month → Feb 28 (never rolling over into March). */
function addMonthsUTC(base: Date, n: number): Date {
  const firstOfTarget = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + n, 1));
  const y = firstOfTarget.getUTCFullYear();
  const m = firstOfTarget.getUTCMonth();
  const daysInTarget = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const day = Math.min(base.getUTCDate(), daysInTarget);
  return new Date(Date.UTC(y, m, day, base.getUTCHours(), base.getUTCMinutes(), base.getUTCSeconds()));
}

/**
 * The start of the current monthly window: the most recent join-date
 * anniversary at or before `now`. Invoices created at/after this instant count
 * against the free limit.
 */
export function monthlyWindowStart(joinedAtISO: string, nowISO: string): Date {
  const joined = new Date(joinedAtISO);
  const now = new Date(nowISO);
  if (Number.isNaN(joined.getTime())) return now; // defensive: treat as "just joined"

  let months = (now.getUTCFullYear() - joined.getUTCFullYear()) * 12 + (now.getUTCMonth() - joined.getUTCMonth());
  let start = addMonthsUTC(joined, months);
  if (start.getTime() > now.getTime()) {
    months -= 1;
    start = addMonthsUTC(joined, months);
  }
  return start;
}

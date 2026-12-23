/**
 * Raqimo's businesses operate on the Africa/Cairo calendar. "Today", "this
 * month" and every due/issue date are business-calendar dates — using the
 * server's UTC date would put a 1 a.m. Cairo invoice on the previous day and
 * show last month's dashboard for the first hours of each month.
 */
export const BUSINESS_TZ = 'Africa/Cairo';

/** YYYY-MM-DD for "now" (or `at`) in the business timezone. */
export function businessToday(at: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TZ }).format(at);
}

/** Adds whole days to a YYYY-MM-DD date (calendar arithmetic, TZ-independent). */
export function addDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** The instant the business day containing `at` began, as an ISO timestamp (Cairo has summer time). */
export function businessDayStart(at: Date = new Date()): string {
  const today = businessToday(at);
  const utcMidnight = Date.parse(`${today}T00:00:00Z`);
  const start = [3, 2].map((h) => new Date(utcMidnight - h * 3_600_000)).find((d) => businessToday(d) === today);
  return (start ?? new Date(utcMidnight)).toISOString();
}

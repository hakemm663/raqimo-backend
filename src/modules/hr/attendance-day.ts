export type WorkMode = 'onsite' | 'remote' | 'hybrid';
export type Break = { kind: 'lunch' | 'prayer' | 'short' | 'other' | 'away'; startedAt: string; endedAt: string | null };

/** Same limit as `os_open_attendance()`: after this an open day is a forgotten check-out. */
export const OPEN_SHIFT_HOURS = 16;

/**
 * Net time worked: out (or now) - in - breaks. A day nobody checked out of has no
 * worked time to report, because the end is unknown.
 */
export function dayMinutes(
  day: { clock_in_at: string; clock_out_at: string | null } | null, breaks: Break[], now = Date.now(),
): { workedMinutes: number; breakMinutes: number; missingCheckOut: boolean } {
  if (!day) return { workedMinutes: 0, breakMinutes: 0, missingCheckOut: false };
  const start = Date.parse(day.clock_in_at);
  const missingCheckOut = !day.clock_out_at && now - start > OPEN_SHIFT_HOURS * 3_600_000;
  const end = day.clock_out_at ? Date.parse(day.clock_out_at) : now;
  const away = breaks.reduce((sum, b) => sum + Math.max(0, (b.endedAt ? Date.parse(b.endedAt) : end) - Date.parse(b.startedAt)), 0);
  return {
    workedMinutes: missingCheckOut ? 0 : Math.max(0, Math.round((end - start - away) / 60_000)),
    breakMinutes: missingCheckOut ? 0 : Math.round(away / 60_000),
    missingCheckOut,
  };
}

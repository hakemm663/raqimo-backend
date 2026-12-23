import { Break, dayMinutes } from './attendance-day';

const at = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 23, h, m)).toISOString();
const day = (out: string | null) => ({ clock_in_at: at(7), clock_out_at: out });
const lunch: Break = { kind: 'lunch', startedAt: at(11), endedAt: at(11, 45) };

describe('dayMinutes', () => {
  it('takes breaks off the time between check-in and check-out', () => {
    expect(dayMinutes(day(at(15)), [lunch])).toEqual({ workedMinutes: 435, breakMinutes: 45, missingCheckOut: false });
  });
  it('stops counting work while a break is open', () => {
    const open: Break = { kind: 'short', startedAt: at(12), endedAt: null };
    expect(dayMinutes(day(null), [lunch, open], Date.parse(at(12, 30))).workedMinutes).toBe(255);
  });
  it('counts the time between two sessions as away', () => {
    const away: Break = { kind: 'away', startedAt: at(10), endedAt: at(13) };
    expect(dayMinutes(day(at(15)), [away]).workedMinutes).toBe(300);
  });
  it('does not invent hours for a forgotten check-out', () => {
    expect(dayMinutes(day(null), [], Date.parse(at(7)) + 20 * 3_600_000)).toEqual({ workedMinutes: 0, breakMinutes: 0, missingCheckOut: true });
  });
  it('is zero before check-in', () => expect(dayMinutes(null, []).workedMinutes).toBe(0));
});

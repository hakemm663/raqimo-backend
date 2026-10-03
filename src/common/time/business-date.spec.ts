import { addDays, businessToday } from './business-date';

describe('business calendar (Africa/Cairo)', () => {
  it('is already "tomorrow" in Cairo late in the UTC evening', () => {
    // 22:30 UTC on 30 Sep = 01:30 on 1 Oct in Cairo (UTC+3)
    expect(businessToday(new Date('2026-09-30T22:30:00Z'))).toBe('2026-10-01');
  });
  it('adds calendar days across month ends', () => {
    expect(addDays('2026-01-31', 1)).toBe('2026-02-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });
});

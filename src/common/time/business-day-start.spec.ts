import { businessDayStart } from './business-date';

describe('businessDayStart', () => {
  it('is Cairo midnight in winter and in summer', () => {
    expect(businessDayStart(new Date('2026-12-23T14:00:00Z'))).toBe('2026-12-22T22:00:00.000Z');
    expect(businessDayStart(new Date('2026-07-10T14:00:00Z'))).toBe('2026-07-09T21:00:00.000Z');
  });
  it('gives the new day just after midnight', () => {
    expect(businessDayStart(new Date('2026-12-23T22:30:00Z'))).toBe('2026-12-23T22:00:00.000Z');
  });
});

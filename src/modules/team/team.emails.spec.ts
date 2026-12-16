import { randomInt } from 'node:crypto';
import { employeeWelcome, tempPassword } from './team.emails';

describe('tempPassword', () => {
  it('is 14 chars with upper, lower, digit and symbol', () => {
    for (let i = 0; i < 50; i++) {
      const p = tempPassword(randomInt);
      expect(p).toHaveLength(14);
      expect(p).toMatch(/[A-Z]/); expect(p).toMatch(/[a-z]/); expect(p).toMatch(/[2-9]/); expect(p).toMatch(/[!@#$%*?]/);
    }
  });
});

describe('employeeWelcome', () => {
  const base = { name: 'Ahmed', businessName: 'Acme <b>', ownerName: 'Hakem', role: 'courier', email: 'a@b.co', loginUrl: 'https://raqmio.com/login' };
  it('includes role, owner, email and password, escaped', () => {
    const m = employeeWelcome({ ...base, password: 'Xy7!abcdEFGH2k' });
    expect(m.html).toContain('Hakem'); expect(m.html).toContain('a@b.co'); expect(m.html).toContain('Xy7!abcdEFGH2k');
    expect(m.html).toContain('Operations &amp; delivery'); expect(m.html).not.toContain('<b>');
  });
  it('omits the password row for an existing account', () => {
    expect(employeeWelcome({ ...base, password: null }).html).not.toContain('Temporary password');
  });
});

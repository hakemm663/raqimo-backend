import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ClientErrorDto } from './client-error.dto';

const errors = (over: Record<string, unknown> = {}) =>
  validateSync(plainToInstance(ClientErrorDto, { message: 'TypeError: x', path: '/app/invoices', source: 'render', release: 'abc1234', ...over })).map((e) => e.property);

describe('ClientErrorDto', () => {
  it('accepts a crash report', () => expect(errors()).toEqual([]));
  it('refuses a path that carries a query string (it can hold a token)', () => expect(errors({ path: '/i?token=1' })).toEqual(['path']));
  it('refuses oversized or unknown content', () => {
    expect(errors({ message: 'x'.repeat(301) })).toEqual(['message']);
    expect(errors({ stack: 'x'.repeat(2001) })).toEqual(['stack']);
    expect(errors({ source: 'other' })).toEqual(['source']);
  });
});

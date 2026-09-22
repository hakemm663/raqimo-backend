import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ContactDto } from './support.dto';

function errorsFor(payload: Record<string, unknown>): string[] {
  const dto = plainToInstance(ContactDto, payload);
  return validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }).flatMap((e) =>
    Object.keys(e.constraints ?? {}),
  );
}

describe('ContactDto validation', () => {
  const valid = { name: 'Sara', email: 'sara@example.com', topic: 'Support', message: 'Hello', locale: 'en' };

  it('accepts a valid submission', () => {
    expect(errorsFor(valid)).toHaveLength(0);
  });

  it('rejects an invalid email', () => {
    expect(errorsFor({ ...valid, email: 'not-an-email' })).toContain('isEmail');
  });

  it('rejects an oversized message (> 4000 chars)', () => {
    expect(errorsFor({ ...valid, message: 'x'.repeat(4001) })).toContain('isLength');
  });

  it('rejects an empty message', () => {
    expect(errorsFor({ ...valid, message: '' })).toContain('isLength');
  });

  it('rejects an unknown topic', () => {
    expect(errorsFor({ ...valid, topic: 'Refund' })).toContain('isIn');
  });

  it('rejects an unknown locale', () => {
    expect(errorsFor({ ...valid, locale: 'fr' })).toContain('isIn');
  });

  it('accepts the Arabic topic labels', () => {
    expect(errorsFor({ ...valid, topic: 'حذف الحساب', locale: 'ar' })).toHaveLength(0);
  });

  it('allows the honeypot field to be present', () => {
    // A bot filling company_website must still pass validation so the service can
    // silently drop it (validation rejecting it would leak that it is a trap).
    expect(errorsFor({ ...valid, company_website: 'http://spam' })).toHaveLength(0);
  });
});

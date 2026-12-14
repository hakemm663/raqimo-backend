import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { QuickReplyDto } from './social.dto';

const check = (o: object) => {
  const dto = plainToInstance(QuickReplyDto, o);
  return { dto, errors: validateSync(dto) };
};

describe('QuickReplyDto', () => {
  it('normalises "/Price" to "price"', () => {
    const { dto, errors } = check({ shortcut: ' /Price ', body: 'Our package is 3,000 EGP.' });
    expect(errors).toHaveLength(0);
    expect(dto.shortcut).toBe('price');
  });
  it('rejects spaces and symbols in the shortcut', () => {
    expect(check({ shortcut: 'my price!', body: 'x' }).errors.length).toBeGreaterThan(0);
  });
  it('rejects an empty or very long body', () => {
    expect(check({ shortcut: 'a', body: '' }).errors.length).toBeGreaterThan(0);
    expect(check({ shortcut: 'a', body: 'x'.repeat(2001) }).errors.length).toBeGreaterThan(0);
  });
});

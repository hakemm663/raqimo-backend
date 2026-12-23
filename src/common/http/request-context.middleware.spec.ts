import { EventEmitter } from 'node:events';
import { RequestContextMiddleware } from './request-context.middleware';

describe('RequestContextMiddleware', () => {
  it('never lets a browser or proxy keep a private answer', () => {
    const headers: Record<string, string> = {};
    const res = Object.assign(new EventEmitter(), { setHeader: (k: string, v: string) => { headers[k] = v; } });
    const next = jest.fn();
    new RequestContextMiddleware().use({ headers: {} } as any, res as any, next);
    expect(headers['Cache-Control']).toBe('no-store');
    expect(headers['X-Request-Id']).toBeTruthy();
    expect(next).toHaveBeenCalled();
  });
});

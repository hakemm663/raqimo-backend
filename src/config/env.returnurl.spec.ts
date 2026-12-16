import { returnUrlEnv } from './env';

describe('returnUrlEnv (PAYMOB_REDIRECT_URL)', () => {
  const schema = returnUrlEnv('PAYMOB_REDIRECT_URL');
  let warn: jest.SpyInstance;
  beforeEach(() => { warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined); });
  afterEach(() => warn.mockRestore());

  it('keeps a full https URL', () => {
    expect(schema.parse('https://app.raqmio.com/app/settings-plan?billing=done'))
      .toBe('https://app.raqmio.com/app/settings-plan?billing=done');
  });

  it('keeps a path, to be resolved against APP_URL', () => {
    const v = schema.parse('/app/settings-plan?billing=done') as string;
    expect(v).toBe('/app/settings-plan?billing=done');
    expect(new URL(v, 'https://app.raqmio.com').toString()).toBe('https://app.raqmio.com/app/settings-plan?billing=done');
  });

  it.each([undefined, '', '   '])('treats %p as unset', (v) => {
    expect(schema.parse(v)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['<app>/app/settings-plan?billing=done', 'app.raqmio.com/app', '//evil.example', 'javascript:alert(1)'])(
    'ignores %p with a warning instead of crashing',
    (v) => {
      expect(schema.parse(v)).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
    },
  );
});

import { BadRequestException } from '@nestjs/common';

jest.mock('../../config/env', () => ({
  loadEnv: () => ({
    META_APP_ID: '111', META_APP_SECRET: 'secret', META_VERIFY_TOKEN: 'v', META_WA_CONFIG_ID: 'cfg-wa',
    SOCIAL_TOKEN_KEY: 'a'.repeat(64), API_PUBLIC_URL: 'https://api.test', META_GRAPH_VERSION: 'v26.0',
  }),
}));

import { decryptToken, encryptToken, GraphError, graphReason, needsReconnect } from './meta';
import { MetaConnectService } from './meta-connect.service';

const B = '02bd3679-918a-4bc4-9508-856f4738a51c';
const U = '05b156fb-a093-4d2e-ad72-da074bb59b6a';

/** Chainable service-role double: every query resolves to the next queued result; calls are recorded. */
function adminDouble(results: any[] = []) {
  const calls: [string, any[]][] = [];
  const q: any = new Proxy({}, {
    get(_t, prop: string) {
      if (prop === 'then') return (res: any, rej: any) => Promise.resolve(results.shift() ?? { data: null, error: null }).then(res, rej);
      return (...args: any[]) => { calls.push([prop, args]); return q; };
    },
  });
  const client = { from: (t: string) => { calls.push(['from', [t]]); return q; }, rpc: (...a: any[]) => { calls.push(['rpc', a]); return q; } };
  return { client, calls };
}

/** Graph double: maps "METHOD path" to a JSON reply (or a Graph error {code}). */
function mockGraph(routes: Record<string, any>) {
  const seen: string[] = [];
  (global as any).fetch = jest.fn(async (url: URL, init: any) => {
    const key = `${init?.method ?? 'GET'} ${url.pathname.replace('/v26.0/', '')}`;
    seen.push(key);
    // An array answers successive calls in order; '?redirect_uri' keys match that query value.
    const r = url.searchParams?.has('redirect_uri') ? routes[`${key}?redirect_uri=${url.searchParams.get('redirect_uri')}`] ?? routes[key] : routes[key];
    const reply = r;
    if (reply === undefined) return { ok: false, status: 404, json: async () => ({ error: { code: 100, message: `no route ${key}` } }) };
    if (reply?.error) return { ok: false, status: 400, json: async () => reply };
    return { ok: true, status: 200, json: async () => reply };
  });
  return seen;
}

describe('graphReason / needsReconnect', () => {
  it('maps Meta codes to stable slugs', () => {
    expect(graphReason(190)).toBe('token_expired');
    expect(graphReason(200)).toBe('permission_missing');
    expect(graphReason(80007)).toBe('rate_limited');
    expect(graphReason(133010)).toBe('number_not_registered');
    expect(graphReason(131047)).toBe('window_closed');
    expect(graphReason(undefined)).toBe('meta_error');
  });
  it('asks for a reconnect only when a new login fixes it', () => {
    expect(needsReconnect(190)).toBe(true);
    expect(needsReconnect(10)).toBe(true);
    expect(needsReconnect(613)).toBe(false);
    expect(needsReconnect(131026)).toBe(false);
    expect(new GraphError('x', 190).needsReconnect).toBe(true);
  });
});

describe('MetaConnectService.embeddedSignup', () => {
  const dto = { code: 'c'.repeat(20), wabaId: '5550001', phoneNumberId: '7770001' };

  it('exchanges the code, registers the number with a stored PIN and subscribes the WABA', async () => {
    const seen = mockGraph({
      'GET oauth/access_token': { access_token: 'biz-token' },
      'GET 5550001/phone_numbers': { data: [{ id: '7770001', display_phone_number: '+20 100 000 0001', verified_name: 'Nile Store' }] },
      'POST 5550001/subscribed_apps': { success: true },
      'POST 7770001/register': { success: true },
    });
    const { client, calls } = adminDouble([
      { data: null, error: null },             // existing channel lookup
      { data: { id: 'ch1' }, error: null },    // insert channel
      { data: null, error: null },             // secrets upsert
      { data: null, error: null },             // markSubscribed
    ]);
    const svc = new MetaConnectService({ admin: () => client } as any);
    const out = await svc.embeddedSignup(B, U, dto);
    expect(out).toEqual(expect.objectContaining({ channelId: 'ch1', name: 'Nile Store', webhookSubscribed: true }));
    expect(seen).toContain('POST 7770001/register');
    const secret = calls.find(([m, a]) => m === 'upsert' && a[0]?.channel_id === 'ch1')![1][0];
    expect(decryptToken(secret.access_token_enc)).toBe('biz-token');
    expect(decryptToken(secret.pin_enc)).toMatch(/^\d{6}$/);
    expect(secret.token_expires_at).toBeNull();
  });

  it('refuses a number that is not in the chosen WhatsApp Business Account', async () => {
    mockGraph({
      'GET oauth/access_token': { access_token: 't' },
      'GET 7770001': { id: '7770001' },
      'GET 5550001/phone_numbers': { data: [{ id: '9990000' }] },
    });
    const svc = new MetaConnectService({ admin: () => adminDouble().client } as any);
    const err = await svc.embeddedSignup(B, U, dto).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toEqual(expect.objectContaining({ error: 'number_not_in_account' }));
  });

  it('finds the WABA and its live number from the token when the popup sent no ids', async () => {
    const seen = mockGraph({
      'GET oauth/access_token': { access_token: 'biz-token' },
      'GET debug_token': { data: { granular_scopes: [{ scope: 'whatsapp_business_management', target_ids: ['5550001'] }] } },
      'GET 5550001/phone_numbers': { data: [{ id: '7770009', status: 'PENDING' }, { id: '7770001', status: 'CONNECTED', verified_name: 'Raqimo', display_phone_number: '+1 555-924-7170' }] },
      'POST 5550001/subscribed_apps': { success: true },
    });
    const { client } = adminDouble([{ data: null, error: null }, { data: { id: 'ch3' }, error: null }, { data: null, error: null }, { data: null, error: null }]);
    const svc = new MetaConnectService({ admin: () => client } as any);
    const out = await svc.embeddedSignup(B, U, { code: 'c'.repeat(20) });
    expect(out).toEqual(expect.objectContaining({ channelId: 'ch3', handle: '+1 555-924-7170' }));
    expect(seen).not.toContain('POST 7770001/register');
  });

  it('exchanges the code with the SDK dialog redirect_uri, retrying without its hash', async () => {
    const xd = 'https://staticxx.facebook.com/x/connect/xd_arbiter/?version=46';
    const mismatch = { error: { code: 100, error_subcode: 36008, message: 'redirect_uri mismatch' } };
    const seen = mockGraph({
      'GET oauth/access_token': mismatch,
      [`GET oauth/access_token?redirect_uri=${xd}#cb=f1`]: mismatch,
      [`GET oauth/access_token?redirect_uri=${xd}`]: { access_token: 'biz-token' },
      'GET 5550001/phone_numbers': { data: [{ id: '7770001', status: 'CONNECTED', verified_name: 'Raqimo' }] },
      'POST 5550001/subscribed_apps': { success: true },
    });
    const { client } = adminDouble([{ data: null, error: null }, { data: { id: 'ch4' }, error: null }, { data: null, error: null }, { data: null, error: null }]);
    const svc = new MetaConnectService({ admin: () => client } as any);
    const out = await svc.embeddedSignup(B, U, { ...dto, redirectUri: `${xd}#cb=f1` });
    expect(out).toEqual(expect.objectContaining({ channelId: 'ch4' }));
    expect(seen.filter((k) => k === 'GET oauth/access_token')).toHaveLength(2);
  });

  it('turns an expired code into a slug, never Meta internals', async () => {
    mockGraph({ 'GET oauth/access_token': { error: { code: 190, message: 'Error validating verification code' } } });
    const svc = new MetaConnectService({ admin: () => adminDouble().client } as any);
    const err = await svc.embeddedSignup(B, U, dto).catch((e) => e);
    expect(err.getResponse()).toEqual(expect.objectContaining({ error: 'token_expired' }));
  });

  it('marks the channel and asks for the PIN when registration fails', async () => {
    mockGraph({
      'GET oauth/access_token': { access_token: 't' },
      'GET 7770001': { id: '7770001' },
      'GET 5550001/phone_numbers': { data: [{ id: '7770001' }] },
      'POST 5550001/subscribed_apps': { success: true },
      'POST 7770001/register': { error: { code: 100, message: 'PIN mismatch' } },
    });
    const { client, calls } = adminDouble([{ data: null, error: null }, { data: { id: 'ch2' }, error: null }]);
    const svc = new MetaConnectService({ admin: () => client } as any);
    const err = await svc.embeddedSignup(B, U, dto).catch((e) => e);
    expect(err.getResponse()).toEqual(expect.objectContaining({ message: expect.stringContaining('PIN') }));
    expect(calls).toEqual(expect.arrayContaining([['rpc', ['social_channel_health', expect.objectContaining({ p_channel: 'ch2', p_ok: false })]]]));
  });
});

describe('MetaConnectService.checkChannels', () => {
  it('flags an expired token, ignores rate limits, keeps healthy channels active', async () => {
    mockGraph({
      'GET page-ok': { id: 'page-ok' },
      'GET page-expired': { error: { code: 190, message: 'expired' } },
      'GET page-busy': { error: { code: 613, message: 'slow down' } },
    });
    const enc = encryptToken('tok');
    const { client, calls } = adminDouble([
      { data: [
        { id: 'a', platform: 'messenger', external_id: 'page-ok', page_id: 'page-ok' },
        { id: 'b', platform: 'messenger', external_id: 'page-expired', page_id: 'page-expired' },
        { id: 'c', platform: 'messenger', external_id: 'page-busy', page_id: 'page-busy' },
      ], error: null },
      { data: { access_token_enc: enc }, error: null }, { data: null, error: null },
      { data: { access_token_enc: enc }, error: null }, { data: null, error: null },
      { data: { access_token_enc: enc }, error: null },
      { data: 2, error: null },
    ]);
    const svc = new MetaConnectService({ admin: () => client } as any);
    const out = await svc.checkChannels();
    expect(out).toEqual({ checked: 2, broken: 1, expiryWarnings: 2 });
    const health = calls.filter(([m, a]) => m === 'rpc' && a[0] === 'social_channel_health').map(([, a]) => a[1]);
    expect(health).toEqual([
      { p_channel: 'a', p_ok: true },
      { p_channel: 'b', p_ok: false, p_code: 'token_expired', p_message: expect.stringContaining('expired') },
    ]);
  });
});

describe('App Review limit', () => {
  it('is not a broken channel and says how to fix it', async () => {
    mockGraph({ 'POST 1/messages': { error: { code: 10, message: 'Cannot message users who are not admins, developers or testers of the app until pages_messaging permission is reviewed and the app is live.' } } });
    const { graph: g } = await import('./meta');
    const err = await g('1/messages', { method: 'POST', body: {} }).catch((e) => e);
    expect(err.reason).toBe('app_review_required');
    expect(err.needsReconnect).toBe(false);
    expect(err.message).toContain('tester');
  });
});

jest.mock('../../config/env', () => ({
  loadEnv: () => ({
    META_APP_ID: '111', META_APP_SECRET: 'secret', META_VERIFY_TOKEN: 'v',
    SOCIAL_TOKEN_KEY: 'a'.repeat(64), API_PUBLIC_URL: 'https://api.test', META_GRAPH_VERSION: 'v26.0',
  }),
}));

import { encryptToken } from './meta';
import { MetaConnectService } from './meta-connect.service';
import { SocialService } from './social.service';
import { addDays, businessToday } from '../../common/time/business-date';

const B = '02bd3679-918a-4bc4-9508-856f4738a51c';
const CH = { id: 'ch-1', business_id: B, platform: 'messenger', external_id: 'PAGE', name: 'Page', status: 'active' };

/** Chainable service-role double: every awaited query resolves to the next queued result; calls are recorded. */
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
const args = (calls: [string, any[]][], op: string) => calls.filter(([p]) => p === op).map(([, a]) => a)
  // the Settings → Webhooks delivery log (one batch insert at the end of ingest) is not part of these flows
  .filter((a) => !(op === 'insert' && Array.isArray(a[0]) && a[0][0]?.entity_type === 'webhook'));

function mockGraph(routes: Record<string, any>) {
  const seen: string[] = [];
  (global as any).fetch = jest.fn(async (url: URL) => {
    const key = url.pathname.replace('/v26.0/', '');
    seen.push(`${key}?${url.searchParams.toString()}`);
    const reply = routes[key];
    if (reply === undefined || reply?.error) return { ok: false, status: 400, json: async () => reply ?? { error: { code: 100, message: 'no route' } } };
    return { ok: true, status: 200, json: async () => reply };
  });
  return seen;
}

const leadPayload = { object: 'page', entry: [{ id: 'PAGE', changes: [{ field: 'leadgen', value: { leadgen_id: 'LG1', page_id: 'PAGE', form_id: 'F1', ad_id: 'AD1' } }] }] };
const notifications = () => ({ ownerOf: jest.fn(async () => 'owner-1'), sendToUser: jest.fn(async () => undefined) });

describe('SocialService Lead Ads ingest', () => {
  it('claims the leadgen id, creates the lead and links the touch with its campaign', async () => {
    mockGraph({ LG1: { created_time: '2026-12-15T10:00:00+0000', platform: 'ig', campaign_id: 'CMP1', campaign_name: 'Ramadan', adset_id: 'AS1', ad_id: 'AD1', ad_name: 'Video A',
      field_data: [{ name: 'full_name', values: ['Salma'] }, { name: 'phone_number', values: ['0100 123 4567'] }] } });
    const { client, calls } = adminDouble([
      { data: CH }, { data: [{ id: 'T1' }], error: null }, { data: { access_token_enc: encryptToken('page-tok') } },
      { data: [] }, { data: { id: 'C1' }, error: null }, { data: null }, { error: null },
    ]);
    const n = notifications();
    const svc = new SocialService({ admin: () => client } as any, n as any);
    await svc.ingest(leadPayload);
    expect(args(calls, 'upsert')[0]).toEqual([expect.objectContaining({ kind: 'lead_form', external_id: 'LG1', ad_id: 'AD1' }),
      { onConflict: 'business_id,kind,external_id', ignoreDuplicates: true }]);
    expect(args(calls, 'eq')).toContainEqual(['phone_key', '201001234567']);
    expect(args(calls, 'insert')[0][0]).toMatchObject({ name: 'Salma', source: 'instagram_ads', lifecycle_stage: 'lead' });
    expect(args(calls, 'update')[0][0]).toMatchObject({ customer_id: 'C1', platform: 'instagram', campaign_id: 'CMP1', campaign_name: 'Ramadan', ad_name: 'Video A' });
    expect(n.sendToUser).toHaveBeenCalledTimes(1);
  });

  it('skips a retried lead without calling Meta', async () => {
    const seen = mockGraph({});
    const { client, calls } = adminDouble([{ data: CH }, { data: [], error: null }]);
    await new SocialService({ admin: () => client } as any, notifications() as any).ingest(leadPayload);
    expect(seen).toHaveLength(0);
    expect(args(calls, 'insert')).toHaveLength(0);
  });

  it('releases the claim when Meta fails, so the retry can succeed', async () => {
    mockGraph({ LG1: { error: { code: 2, message: 'temporary' } } });
    const { client, calls } = adminDouble([{ data: CH }, { data: [{ id: 'T1' }], error: null }, { data: { access_token_enc: encryptToken('page-tok') } }]);
    await new SocialService({ admin: () => client } as any, notifications() as any).ingest(leadPayload);
    expect(args(calls, 'delete')).toHaveLength(1);
    expect(args(calls, 'is')).toContainEqual(['customer_id', null]);
  });

  it('attaches the lead to the existing contact with the same phone', async () => {
    mockGraph({ LG1: { platform: 'fb', field_data: [{ name: 'phone_number', values: ['+201001234567'] }] } });
    const { client, calls } = adminDouble([
      { data: CH }, { data: [{ id: 'T1' }], error: null }, { data: { access_token_enc: encryptToken('page-tok') } },
      { data: [{ id: 'C-OLD' }] }, { data: null }, { error: null },
    ]);
    await new SocialService({ admin: () => client } as any, notifications() as any).ingest(leadPayload);
    expect(args(calls, 'insert').map((a) => a[0].kind)).toEqual(['note']);
    expect(args(calls, 'update')[0][0]).toMatchObject({ customer_id: 'C-OLD', platform: 'facebook' });
  });

  it('records a click-to-WhatsApp touch with the campaign behind the ad', async () => {
    mockGraph({ AD9: { name: 'Promo', adset: { id: 'AS9', name: 'Cairo' }, campaign: { id: 'CMP9', name: 'Eid' } } });
    const { client, calls } = adminDouble([
      { data: { ...CH, platform: 'whatsapp', external_id: 'PN1' } }, { data: { customer_id: 'C1' } }, { data: null },
      { data: { scopes: ['ads_read'] } }, { data: { user_token_enc: encryptToken('user-tok') } }, { error: null },
    ]);
    const svc = new SocialService({ admin: () => client } as any, notifications() as any);
    await (svc as any).inbound.onReferral({ platform: 'whatsapp', channelExternalId: 'PN1', userId: '201001234567', adId: 'AD9', externalId: 'clid-1', at: '2026-12-15T10:00:00.000Z' });
    expect(args(calls, 'upsert')[0][0]).toMatchObject({ kind: 'ctwa', customer_id: 'C1', ad_id: 'AD9', campaign_id: 'CMP9', campaign_name: 'Eid', ad_name: 'Promo' });
  });
});

describe('MetaConnectService attribution + spend sync', () => {
  it('defaults to the last 30 business days, by source', async () => {
    const rpc = jest.fn(async () => ({ data: { rows: [] }, error: null }));
    const svc = new MetaConnectService({ forUser: () => ({ rpc }) } as any);
    await svc.attribution('jwt', B, {});
    const to = businessToday();
    expect(rpc).toHaveBeenCalledWith('marketing_attribution', { p_business_id: B, p_from: addDays(to, -29), p_to: to, p_group: 'source' });
  });

  it('stores daily spend and leads per campaign', async () => {
    const seen = mockGraph({ 'act_1/insights': { data: [{ campaign_id: 'CMP1', campaign_name: 'Ramadan', date_start: '2026-12-14', spend: '12.50', clicks: '3',
      actions: [{ action_type: 'lead', value: '2' }], account_currency: 'EGP' }] } });
    const { client, calls } = adminDouble([
      { data: [{ business_id: B, ad_accounts: [{ id: 'act_1', currency: 'EGP' }], scopes: ['ads_read'] }] },
      { data: { user_token_enc: encryptToken('user-tok') } }, { data: { id: 'AC1' }, error: null }, { error: null },
    ]);
    const r = await new MetaConnectService({ admin: () => client } as any).syncAdSpend();
    expect(r).toEqual({ accounts: 1, rows: 1 });
    expect(seen[0]).toContain('time_increment=1');
    const [camp, ins] = args(calls, 'upsert');
    expect(camp[0]).toMatchObject({ business_id: B, external_id: 'CMP1', currency: 'EGP' });
    expect(ins[0]).toMatchObject({ campaign_id: 'AC1', date: '2026-12-14', spend: 12.5, leads: 2 });
  });
});

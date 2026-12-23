import { createHmac } from 'node:crypto';
import { aiCost, decryptToken, encryptToken, friendlyGraphError, readState, signState, validSignature, whatsappCost } from './meta';
import { leadFields, parseWebhook, phoneKey } from './webhook-parse';

jest.mock('../../config/env', () => ({ loadEnv: () => ({ AI_USD_PER_M_INPUT: 0.59, AI_USD_PER_M_OUTPUT: 0.79 }) }));
const KEY = 'a'.repeat(64);

describe('token encryption', () => {
  it('round-trips and never stores the plain token', () => {
    const enc = encryptToken('EAAG-secret-token', KEY);
    expect(enc).not.toContain('EAAG');
    expect(decryptToken(enc, KEY)).toBe('EAAG-secret-token');
  });
  it('rejects tampering and wrong keys', () => {
    const enc = encryptToken('x', KEY);
    const parts = enc.split(':'); const bytes = Buffer.from(parts[3], 'base64'); bytes[0] ^= 1; parts[3] = bytes.toString('base64'); // always a different byte: a fixed one matched by chance 1 run in 256
   
    expect(() => decryptToken(parts.join(':'), KEY)).toThrow();
    expect(() => decryptToken(enc, 'b'.repeat(64))).toThrow();
  });
});

describe('webhook signature', () => {
  const raw = Buffer.from('{"object":"page"}');
  const sig = 'sha256=' + createHmac('sha256', 'shh').update(raw).digest('hex');
  it('accepts Meta\'s signature', () => expect(validSignature(raw, sig, 'shh')).toBe(true));
  it('rejects wrong secret, missing header or body', () => {
    expect(validSignature(raw, sig, 'other')).toBe(false);
    expect(validSignature(raw, undefined, 'shh')).toBe(false);
    expect(validSignature(undefined, sig, 'shh')).toBe(false);
    expect(validSignature(raw, sig, undefined)).toBe(false);
  });
});

describe('oauth state', () => {
  it('signs and verifies; rejects tampering and expiry', () => {
    const s = signState({ b: 'biz', u: 'user' }, 'sec', 1_000);
    expect(readState(s, 'sec', 2_000)).toEqual({ b: 'biz', u: 'user' });
    expect(readState(s, 'wrong', 2_000)).toBeNull();
    expect(readState(s, 'sec', 1_000 + 16 * 60_000)).toBeNull();
    expect(readState('x.y', 'sec')).toBeNull();
  });
});

describe('pricing', () => {
  it('prices Egypt messages from the rate card', () => {
    expect(whatsappCost('201001234567', 'marketing', true)).toBe(0.0644);
    expect(whatsappCost('201001234567', 'utility', true)).toBe(0.0036);
    expect(whatsappCost('201001234567', 'service', false)).toBe(0);
    expect(whatsappCost('966500000000', 'marketing', true)).toBeNull();
  });
  it('prices AI tokens', () => expect(aiCost(1_000_000, 1_000_000)).toBeCloseTo(1.38, 6));
  it('turns Meta error codes into plain language', () => {
    expect(friendlyGraphError(131047)).toMatch(/24 hours/);
    expect(friendlyGraphError(190)).toMatch(/expired/);
  });
});

describe('parseWebhook', () => {
  it('reads WhatsApp messages and priced statuses', () => {
    const p = parseWebhook({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: 'PN1' }, contacts: [{ wa_id: '201000000001', profile: { name: 'Mona' } }],
      messages: [{ id: 'wamid.A', from: '201000000001', timestamp: '1765700000', type: 'text', text: { body: 'بكام؟' } },
                 { id: 'wamid.B', from: '201000000001', timestamp: '1765700001', type: 'interactive', interactive: { button_reply: { title: 'Yes' } } }],
      statuses: [{ id: 'wamid.OUT', status: 'delivered', recipient_id: '201000000001', pricing: { billable: true, category: 'service', pricing_model: 'PMP', type: 'regular' } }],
    } }] }] });
    expect(p.inbound).toHaveLength(2);
    expect(p.inbound[0]).toMatchObject({ platform: 'whatsapp', channelExternalId: 'PN1', userId: '201000000001', name: 'Mona', body: 'بكام؟', kind: 'text' });
    expect(p.inbound[1].body).toBe('Yes');
    expect(p.statuses[0]).toMatchObject({ externalId: 'wamid.OUT', status: 'delivered', pricing: { billable: true, category: 'service' } });
  });
  it('reads Messenger + Instagram, skips echoes, reads Lead Ads', () => {
    const page = parseWebhook({ object: 'page', entry: [{ id: 'PAGE', messaging: [
      { sender: { id: 'PSID' }, recipient: { id: 'PAGE' }, timestamp: 1765700000000, message: { mid: 'm1', text: 'hi' } },
      { sender: { id: 'PAGE' }, recipient: { id: 'PSID' }, timestamp: 1765700000001, message: { mid: 'm2', text: 'echo', is_echo: true } },
      { sender: { id: 'PSID' }, recipient: { id: 'PAGE' }, delivery: { mids: ['m9'] } },
    ], changes: [{ field: 'leadgen', value: { leadgen_id: 'L1', page_id: 'PAGE', form_id: 'F1' } }] }] });
    expect(page.inbound).toEqual([expect.objectContaining({ platform: 'messenger', userId: 'PSID', externalId: 'm1', body: 'hi' })]);
    expect(page.statuses).toEqual([expect.objectContaining({ externalId: 'm9', status: 'delivered' })]);
    expect(page.leads).toEqual([{ pageId: 'PAGE', leadgenId: 'L1', formId: 'F1', adId: undefined }]);
    const ig = parseWebhook({ object: 'instagram', entry: [{ id: 'IG1', messaging: [{ sender: { id: 'IGSID' }, timestamp: 1, message: { mid: 'i1', attachments: [{ type: 'image' }] } }] }] });
    expect(ig.inbound[0]).toMatchObject({ platform: 'instagram', channelExternalId: 'IG1', kind: 'image', body: null });
  });
  it('reads ad referrals (click-to-WhatsApp, click-to-Messenger), not post referrals', () => {
    const wa = parseWebhook({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: 'PN1' },
      messages: [
        { id: 'wamid.R', from: '201000000001', timestamp: '1765700000', type: 'text', text: { body: 'price?' },
          referral: { source_type: 'ad', source_id: 'AD1', headline: 'Eid sale', ctwa_clid: 'CLID1' } },
        { id: 'wamid.P', from: '201000000002', timestamp: '1765700000', type: 'text', text: { body: 'hi' }, referral: { source_type: 'post', source_id: 'P1' } },
      ],
    } }] }] });
    expect(wa.referrals).toEqual([expect.objectContaining({ platform: 'whatsapp', userId: '201000000001', adId: 'AD1', externalId: 'CLID1', headline: 'Eid sale' })]);
    const page = parseWebhook({ object: 'page', entry: [{ id: 'PAGE', messaging: [
      { sender: { id: 'PSID' }, timestamp: 1765700000000, referral: { source: 'ADS', type: 'OPEN_THREAD', ad_id: 'AD2', ads_context_data: { ad_title: 'Promo' } } },
      { sender: { id: 'PSID2' }, timestamp: 1765700000001, referral: { source: 'SHORTLINK', ref: 'x' } },
    ] }] });
    expect(page.referrals).toEqual([expect.objectContaining({ platform: 'messenger', userId: 'PSID', adId: 'AD2', headline: 'Promo' })]);
  });
  it('ignores unknown payloads', () => expect(parseWebhook({ object: 'user' })).toEqual({ inbound: [], statuses: [], leads: [], referrals: [], reactions: [], posts: [] }));
});

describe('lead helpers', () => {
  it('maps lead form fields', () => {
    expect(leadFields([{ name: 'first_name', values: ['Ali'] }, { name: 'last_name', values: ['Hassan'] }, { name: 'phone_number', values: ['+201112223334'] }, { name: 'budget', values: ['5000'] }]))
      .toEqual({ name: 'Ali Hassan', phone: '+201112223334', email: undefined, extra: 'budget: 5000' });
  });
  it('matches Egyptian numbers in any format', () => {
    expect(phoneKey('01112223334')).toBe('201112223334');
    expect(phoneKey('+20 111 222 3334')).toBe('201112223334');
    expect(phoneKey('00201112223334')).toBe('201112223334');
  });
});

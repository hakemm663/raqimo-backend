import { generateKeyPairSync, createPublicKey, verify } from 'node:crypto';
import { FcmHttpClient } from './fcm-http';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const creds = { projectId: 'demo-proj', clientEmail: 'sa@demo-proj.iam.gserviceaccount.com', privateKey: pem };

const json = (status: number, body: unknown) =>
  ({ ok: status < 300, status, json: async () => body }) as unknown as Response;

describe('FcmHttpClient', () => {
  it('rejects a key that is not PEM', () => {
    expect(() => new FcmHttpClient({ ...creds, privateKey: 'not-a-key' })).toThrow();
  });

  it('signs an RS256 service-account JWT and caches the access token', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = jest.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return String(url).includes('oauth2') ? json(200, { access_token: 'tok', expires_in: 3600 }) : json(200, { name: 'x' });
    }) as unknown as typeof fetch;
    const c = new FcmHttpClient(creds, fetchFn);
    await c.accessToken();
    await c.accessToken();
    const tokenCalls = calls.filter((x) => x.url.includes('oauth2'));
    expect(tokenCalls).toHaveLength(1);
    const assertion = new URLSearchParams(String(tokenCalls[0].init.body)).get('assertion')!;
    const [h, p, sig] = assertion.split('.');
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
    expect(claims).toMatchObject({ iss: creds.clientEmail, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token' });
    expect(verify('RSA-SHA256', Buffer.from(`${h}.${p}`), createPublicKey(privateKey), Buffer.from(sig, 'base64url'))).toBe(true);
  });

  it('sends one v1 message per token and maps errors to firebase-admin codes', async () => {
    const bodies: any[] = [];
    const fetchFn = jest.fn(async (url: string, init: RequestInit) => {
      if (String(url).includes('oauth2')) return json(200, { access_token: 'tok', expires_in: 3600 });
      const b = JSON.parse(String(init.body));
      bodies.push({ url, auth: (init.headers as Record<string, string>).Authorization, b });
      if (b.message.token === 'dead') return json(404, { error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } });
      if (b.message.token === 'bad') return json(400, { error: { status: 'INVALID_ARGUMENT', message: 'bad token' } });
      return json(200, { name: 'projects/demo-proj/messages/1' });
    }) as unknown as typeof fetch;
    const c = new FcmHttpClient(creds, fetchFn);
    const res = await c.sendEachForMulticast({
      tokens: ['ok', 'dead', 'bad'],
      notification: { title: 'T', body: 'B' },
      data: { type: 'invoice', invoice_id: undefined },
      android: { priority: 'high', notification: { channelId: 'raqimo_main' } },
    });
    expect(res.successCount).toBe(1);
    expect(res.responses.map((r) => r.error?.code)).toEqual([undefined, 'messaging/registration-token-not-registered', 'messaging/invalid-argument']);
    expect(bodies[0].url).toBe('https://fcm.googleapis.com/v1/projects/demo-proj/messages:send');
    expect(bodies[0].auth).toBe('Bearer tok');
    expect(bodies[0].b.message).toMatchObject({ token: 'ok', data: { type: 'invoice' }, android: { priority: 'HIGH', notification: { channel_id: 'raqimo_main' } } });
    expect('invoice_id' in bodies[0].b.message.data).toBe(false);
  });

  it('reports a network failure for that token instead of throwing', async () => {
    const fetchFn = jest.fn(async (url: string) => {
      if (String(url).includes('oauth2')) return json(200, { access_token: 'tok' });
      throw new Error('ECONNRESET');
    }) as unknown as typeof fetch;
    const res = await new FcmHttpClient(creds, fetchFn).sendEachForMulticast({ tokens: ['a'], notification: { title: 't', body: 'b' } });
    expect(res).toEqual({ successCount: 0, responses: [{ success: false, error: { code: 'messaging/network-error', message: 'Error: ECONNRESET' } }] });
  });
});

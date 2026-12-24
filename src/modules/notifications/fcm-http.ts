import { createPrivateKey, KeyObject, sign } from 'node:crypto';

/**
 * Firebase Cloud Messaging over the HTTP v1 API, with Node's own crypto + fetch.
 *
 * Replaces firebase-admin (one call used: sendEachForMulticast), whose transitive
 * dependencies (node-fetch, protobufjs, @fastify/busboy) carry advisories with no
 * fixed version. Results keep firebase-admin's shape and error codes
 * (`messaging/registration-token-not-registered`, …) so callers stay unchanged.
 *
 * Docs: https://firebase.google.com/docs/cloud-messaging/send/v1-api and
 * https://developers.google.com/identity/protocols/oauth2/service-account#httprest
 */
export interface FcmCredentials {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

export interface FcmMulticast {
  tokens: string[];
  notification: { title: string; body: string };
  data?: Record<string, string | undefined>;
  android?: { priority?: 'high' | 'normal'; ttl?: string; notification?: { channelId?: string; sound?: string; tag?: string; count?: number } };
  apns?: { headers?: Record<string, string>; payload: { aps: { sound?: string; badge?: number; 'thread-id'?: string } } };
  webpush?: { headers?: Record<string, string>; notification: { title: string; body: string; icon?: string; badge?: string; tag?: string; lang?: string; dir?: 'ltr' | 'rtl' } };
}

export interface FcmSendResult {
  success: boolean;
  error?: { code: string; message: string };
}

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const TIMEOUT_MS = 10_000;

/** FCM v1 error status → the firebase-admin code callers already handle. */
const CODE: Record<string, string> = {
  UNREGISTERED: 'messaging/registration-token-not-registered',
  INVALID_ARGUMENT: 'messaging/invalid-argument',
  SENDER_ID_MISMATCH: 'messaging/mismatched-credential',
  QUOTA_EXCEEDED: 'messaging/message-rate-exceeded',
  UNAVAILABLE: 'messaging/server-unavailable',
  INTERNAL: 'messaging/internal-error',
  THIRD_PARTY_AUTH_ERROR: 'messaging/third-party-auth-error',
};

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export class FcmHttpClient {
  private readonly key: KeyObject;
  private token?: { value: string; expiresAt: number };

  /** Throws when the private key is not a valid PEM key (same moment firebase-admin's cert() did). */
  constructor(private readonly creds: FcmCredentials, private readonly fetchFn: typeof fetch = fetch) {
    this.key = createPrivateKey(creds.privateKey);
  }

  /** A short-lived OAuth access token from a signed service-account JWT, cached until 1 min before expiry. */
  async accessToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this.token && this.token.expiresAt - 60 > now) return this.token.value;
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(JSON.stringify({ iss: this.creds.clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }));
    const signature = b64url(sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), this.key));
    const res = await this.fetchFn(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${header}.${claims}.${signature}`,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !json.access_token) throw new Error(`FCM auth failed (${res.status}${json.error ? `: ${json.error}` : ''})`);
    this.token = { value: json.access_token, expiresAt: now + (json.expires_in ?? 3600) };
    return json.access_token;
  }

  /** One request per token (FCM v1 has no multicast); never throws for a single token's failure. */
  async sendEachForMulticast(msg: FcmMulticast): Promise<{ successCount: number; responses: FcmSendResult[] }> {
    const auth = await this.accessToken();
    const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.creds.projectId)}/messages:send`;
    const data = Object.fromEntries(Object.entries(msg.data ?? {}).filter(([, v]) => v !== undefined)) as Record<string, string>;
    const responses = await Promise.all(
      msg.tokens.map(async (token): Promise<FcmSendResult> => {
        const message = {
          token,
          notification: msg.notification,
          ...(Object.keys(data).length ? { data } : {}),
          ...(msg.android
            ? {
                android: {
                  priority: msg.android.priority === 'high' ? 'HIGH' : 'NORMAL',
                  ttl: msg.android.ttl,
                  notification: {
                    channel_id: msg.android.notification?.channelId,
                    sound: msg.android.notification?.sound,
                    tag: msg.android.notification?.tag,
                    notification_count: msg.android.notification?.count,
                  },
                },
              }
            : {}),
          ...(msg.apns ? { apns: msg.apns } : {}),
          ...(msg.webpush ? { webpush: msg.webpush } : {}),
        };
        try {
          const res = await this.fetchFn(url, {
            method: 'POST',
            headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ message }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
          if (res.ok) return { success: true };
          const body = (await res.json().catch(() => ({}))) as {
            error?: { status?: string; message?: string; details?: Array<{ errorCode?: string }> };
          };
          const status = body.error?.details?.find((d) => d.errorCode)?.errorCode ?? body.error?.status ?? `HTTP_${res.status}`;
          return { success: false, error: { code: CODE[status] ?? `messaging/${status.toLowerCase().replace(/_/g, '-')}`, message: body.error?.message ?? '' } };
        } catch (err) {
          return { success: false, error: { code: 'messaging/network-error', message: String(err) } };
        }
      }),
    );
    return { successCount: responses.filter((r) => r.success).length, responses };
  }
}

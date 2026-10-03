import { BadRequestException, HttpException } from '@nestjs/common';
import { SupportService } from './support.service';
import type { SupabaseService } from '../../supabase/supabase.service';
import type { EmailService } from '../../email/email.service';

/** Build a SupabaseService test double. `anonRpc` receives the public-flow RPCs, `adminRpc` the destructive one. */
function makeSupabase(opts: {
  anonRpc?: jest.Mock;
  adminRpc?: jest.Mock;
} = {}) {
  const anonRpc = opts.anonRpc ?? jest.fn().mockResolvedValue({ data: {}, error: null });
  const adminRpc = opts.adminRpc ?? jest.fn().mockResolvedValue({ data: {}, error: null });
  return {
    supabase: {
      anon: () => ({ rpc: anonRpc }),
      // The public-flow RPCs (contact, deletion request/verify) are closed to
      // anon and called with the service role; perform_account_deletion is the
      // destructive one. Route them to separate mocks so tests can tell them apart.
      admin: () => ({
        rpc: (fn: string, args: unknown) => (fn === 'perform_account_deletion' ? adminRpc(fn, args) : anonRpc(fn, args)),
      }),
    } as unknown as SupabaseService,
    anonRpc,
    adminRpc,
  };
}

function makeEmail() {
  const send = jest.fn().mockResolvedValue(true);
  return { email: { send, enabled: true } as unknown as EmailService, send };
}

describe('SupportService — contact', () => {
  it('stores the message and emails support + auto-reply', async () => {
    const { supabase, anonRpc } = makeSupabase();
    const { email, send } = makeEmail();
    const svc = new SupportService(supabase, email);

    const res = await svc.contact(
      { name: 'Sara', email: 'sara@example.com', topic: 'Support', message: 'Hi there', locale: 'en' },
      '1.2.3.4',
      'jest',
    );

    expect(res).toEqual({ ok: true });
    expect(anonRpc).toHaveBeenCalledWith('submit_contact_message', expect.objectContaining({
      p_topic: 'support', p_email: 'sara@example.com', p_ip: '1.2.3.4',
    }));
    // Allow the fire-and-forget emails to run.
    await new Promise((r) => setImmediate(r));
    // One to the support inbox, one auto-reply to the sender.
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.some(([m]) => m.to === 'raqimosupport@gmail.com')).toBe(true);
    expect(send.mock.calls.some(([m]) => m.to === 'sara@example.com')).toBe(true);
  });

  it('normalises Arabic topic labels to the canonical key', async () => {
    const { supabase, anonRpc } = makeSupabase();
    const { email } = makeEmail();
    const svc = new SupportService(supabase, email);
    await svc.contact(
      { name: 'Omar', email: 'omar@example.com', topic: 'طلب خصوصية', message: 'بيانات', locale: 'ar' },
      null,
      null,
    );
    expect(anonRpc).toHaveBeenCalledWith('submit_contact_message', expect.objectContaining({ p_topic: 'privacy' }));
  });

  it('silently drops a honeypot submission without storing or emailing', async () => {
    const { supabase, anonRpc } = makeSupabase();
    const { email, send } = makeEmail();
    const svc = new SupportService(supabase, email);

    const res = await svc.contact(
      { name: 'Bot', email: 'bot@spam.com', topic: 'Support', message: 'spam', locale: 'en', company_website: 'http://spam' },
      '9.9.9.9',
      'bot',
    );

    expect(res).toEqual({ ok: true });
    expect(anonRpc).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('maps a rate_limited RPC error to 429', async () => {
    const anonRpc = jest.fn().mockResolvedValue({ data: null, error: { message: 'rate_limited' } });
    const { supabase } = makeSupabase({ anonRpc });
    const { email } = makeEmail();
    const svc = new SupportService(supabase, email);

    await expect(
      svc.contact({ name: 'A', email: 'a@b.com', topic: 'Support', message: 'x', locale: 'en' }, '1.1.1.1', 'ua'),
    ).rejects.toBeInstanceOf(HttpException);
  });
});

describe('SupportService — account deletion', () => {
  it('does not email a code when the account does not exist (no enumeration)', async () => {
    const anonRpc = jest.fn().mockResolvedValue({ data: { user_exists: false }, error: null });
    const { supabase } = makeSupabase({ anonRpc });
    const { email, send } = makeEmail();
    const svc = new SupportService(supabase, email);

    const res = await svc.requestAccountDeletion({ email: 'ghost@example.com', locale: 'en' }, '1.1.1.1', 'ua');

    expect(res.ok).toBe(true);
    await new Promise((r) => setImmediate(r));
    expect(send).not.toHaveBeenCalled();
  });

  it('emails a 6-digit code when the account exists', async () => {
    const anonRpc = jest.fn().mockResolvedValue({ data: { user_exists: true }, error: null });
    const { supabase } = makeSupabase({ anonRpc });
    const { email, send } = makeEmail();
    const svc = new SupportService(supabase, email);

    await svc.requestAccountDeletion({ email: 'real@example.com', locale: 'en' }, null, null);
    await new Promise((r) => setImmediate(r));

    expect(send).toHaveBeenCalledTimes(1);
    const [msg] = send.mock.calls[0];
    expect(msg.to).toBe('real@example.com');
    expect(msg.html).toMatch(/\d{6}/); // the code is embedded
  });

  it('never deletes on an unverified (wrong) code', async () => {
    const anonRpc = jest.fn().mockResolvedValue({ data: { verified: false, reason: 'mismatch' }, error: null });
    const adminRpc = jest.fn();
    const { supabase } = makeSupabase({ anonRpc, adminRpc });
    const { email } = makeEmail();
    const svc = new SupportService(supabase, email);

    await expect(
      svc.confirmAccountDeletion({ email: 'real@example.com', code: '000000', locale: 'en' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    // The destructive service-role RPC is never reached.
    expect(adminRpc).not.toHaveBeenCalled();
  });

  it('deletes and sends a confirmation email on a verified code', async () => {
    const anonRpc = jest.fn().mockResolvedValue({ data: { verified: true, request_id: 'req-1' }, error: null });
    const adminRpc = jest.fn().mockResolvedValue({ data: { deleted: true, email: 'real@example.com' }, error: null });
    const { supabase } = makeSupabase({ anonRpc, adminRpc });
    const { email, send } = makeEmail();
    const svc = new SupportService(supabase, email);

    const res = await svc.confirmAccountDeletion({ email: 'real@example.com', code: '123456', locale: 'en' });

    expect(res).toEqual({ deleted: true });
    expect(adminRpc).toHaveBeenCalledWith('perform_account_deletion', { p_request_id: 'req-1' });
    await new Promise((r) => setImmediate(r));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].to).toBe('real@example.com');
  });

  it('hashes the OTP with the email so the same code differs per address', async () => {
    const anonRpc = jest.fn().mockResolvedValue({ data: { user_exists: true }, error: null });
    const { supabase } = makeSupabase({ anonRpc });
    const { email } = makeEmail();
    const svc = new SupportService(supabase, email);

    await svc.requestAccountDeletion({ email: 'a@example.com' }, null, null);
    await svc.requestAccountDeletion({ email: 'b@example.com' }, null, null);

    const hashA = anonRpc.mock.calls[0][1].p_otp_hash;
    const hashB = anonRpc.mock.calls[1][1].p_otp_hash;
    expect(hashA).toHaveLength(64); // sha-256 hex
    expect(hashA).not.toBe(hashB);
  });
});

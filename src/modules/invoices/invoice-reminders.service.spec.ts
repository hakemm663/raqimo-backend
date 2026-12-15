jest.mock('../../config/env', () => ({ loadEnv: () => ({ APP_PUBLIC_URL: 'https://app.test/', SOCIAL_TOKEN_KEY: 'a'.repeat(64), META_GRAPH_VERSION: 'v26.0' }) }));

import { ClaimedReminder, InvoiceRemindersService, reminderText } from './invoice-reminders.service';
import { GraphError } from '../social/meta';

const R: ClaimedReminder = {
  id: 'r1', channel: 'email', to: 'laila@example.com', offsetDays: 3, businessId: 'b1', invoiceId: 'i1', invoiceNumber: 'INV-0042',
  balance: 1500, currency: 'EGP', dueDate: '2026-12-12', shareToken: 'tok', customerId: 'c1', customerName: 'Laila <b>',
  businessName: 'Nile Studio', businessEmail: 'hi@nile.test', language: 'en', whatsappChannelId: 'ch1', whatsappTemplate: 'payment_reminder', whatsappLanguage: 'ar',
};

function admin(claimed: ClaimedReminder[]) {
  const calls: [string, any[]][] = [];
  const q: any = new Proxy({}, {
    get(_t, prop: string) {
      if (prop === 'then') return (res: any) => Promise.resolve({ data: null, error: null }).then(res);
      return (...a: any[]) => { calls.push([prop, a]); return q; };
    },
  });
  const client = { rpc: jest.fn(async () => ({ data: claimed, error: null })), from: (t: string) => { calls.push(['from', [t]]); return q; } };
  return { client, calls };
}

describe('reminderText', () => {
  it('says overdue / due today / due on, escapes HTML and orders the WhatsApp parameters', () => {
    const t = reminderText(R, 'https://app.test/i/tok');
    expect(t.subject).toBe('Reminder: invoice INV-0042 from Nile Studio — 1,500.00 EGP');
    expect(t.text).toContain('is overdue since 2026-12-12');
    expect(t.html).toContain('Laila &lt;b&gt;');
    expect(t.html).toContain('<a href="https://app.test/i/tok">');
    expect(t.params).toEqual(['Laila <b>', 'INV-0042', '1,500.00 EGP', '2026-12-12', 'https://app.test/i/tok']);
    expect(reminderText({ ...R, offsetDays: 0, language: 'ar' }, 'x').text).toContain('مستحقة اليوم');
    expect(reminderText({ ...R, offsetDays: -3 }, 'x').text).toContain('is due on 2026-12-12');
  });
});

describe('InvoiceRemindersService.run', () => {
  it('emails, marks sent and logs a delivered event with the reminder link', async () => {
    const { client, calls } = admin([R]);
    const email = { send: jest.fn(async () => true) };
    const r = await new InvoiceRemindersService({ admin: () => client } as any, email as any, {} as any).run();
    expect(r).toEqual({ sent: 1, failed: 0 });
    expect(email.send).toHaveBeenCalledWith(expect.objectContaining({ to: 'laila@example.com', replyTo: 'hi@nile.test' }));
    expect((email.send.mock.calls[0] as any)[0].html).toContain('https://app.test/i/tok');
    expect(calls.find(([p]) => p === 'update')![1][0]).toMatchObject({ status: 'sent' });
    expect(calls.find(([p]) => p === 'insert')![1][0]).toMatchObject({ type: 'delivered', channel: 'email', meta: { reminder: true, offset_days: 3 } });
  });

  it('sends the WhatsApp template and records Meta failures by reason', async () => {
    const { client, calls } = admin([{ ...R, channel: 'whatsapp', to: '201001112222' }]);
    const social = { sendSystemTemplate: jest.fn(async () => { throw new GraphError('Template not approved', 132001); }) };
    const r = await new InvoiceRemindersService({ admin: () => client } as any, {} as any, social as any).run();
    expect(r).toEqual({ sent: 0, failed: 1 });
    expect(social.sendSystemTemplate).toHaveBeenCalledWith(expect.objectContaining({ channelId: 'ch1', to: '201001112222', template: 'payment_reminder', language: 'ar' }));
    expect(calls.find(([p]) => p === 'update')![1][0]).toMatchObject({ status: 'failed' });
    expect(calls.some(([p]) => p === 'insert')).toBe(false);
  });
});

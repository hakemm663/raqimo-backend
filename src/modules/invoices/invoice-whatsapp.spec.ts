let ENV: Record<string, unknown> = { APP_PUBLIC_URL: 'https://app.raqmio.com', NODE_ENV: 'test' };
jest.mock('../../config/env', () => ({ loadEnv: () => ENV }));

import { InvoiceWhatsAppService, waErrorCode } from './invoice-whatsapp.service';
import { GraphError } from '../social/meta';

const B = '7031393b-e9f7-4512-9d3e-35ba4f8f9cd9';
const INV = '11111111-2222-4333-8444-555555555555';
type Op = { table: string; method: string; args: any[]; filters: [string, any][] };
const HOUR = 3600_000;

function make(o: { invoice?: any; channels?: any[]; conv?: any; settings?: any; prior?: any[] } = {}) {
  const ops: Op[] = [];
  const invoice = o.invoice ?? { id: INV, invoice_number: 'INV-0015', total: 1199, amount_paid: 0, due_date: '2026-12-20', status: 'sent', currency: 'EGP',
    public_share_token: 'tok123', customer_id: 'c1', customer: { id: 'c1', name: 'Mona', phone: '0100 123 4567' } };
  const answer = (op: Op) => {
    if (op.method !== 'select') return { data: null, error: null };
    switch (op.table) {
      case 'invoices': return { data: invoice, error: null };
      case 'social_channels': return { data: o.channels ?? [{ id: 'wa-ch', status: 'active', platform: 'whatsapp' }], error: null };
      case 'invoice_reminder_settings': return { data: o.settings === undefined ? { language: 'ar', whatsapp_template: 'payment_reminder', whatsapp_language: 'ar', whatsapp_channel_id: 'wa-ch' } : o.settings, error: null };
      case 'social_conversations': return { data: o.conv ?? null, error: null };
      case 'businesses': return { data: { name: 'Raqimo Teck' }, error: null };
      case 'invoice_events': return { data: o.prior ?? [], error: null };
      default: return { data: null, error: null };
    }
  };
  const client: any = {
    from(table: string) {
      const op: Op = { table, method: 'select', args: [], filters: [] };
      ops.push(op);
      const q: any = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') return (res: any, rej: any) => Promise.resolve(answer(op)).then(res, rej);
          if (prop === 'single' || prop === 'maybeSingle') return () => Promise.resolve(answer(op));
          return (...args: any[]) => {
            if (['insert', 'update', 'upsert', 'delete'].includes(prop)) { op.method = prop; op.args = args; }
            else if (prop === 'eq') op.filters.push([args[0], args[1]]);
            return q;
          };
        },
      });
      return q;
    },
  };
  const social = { send: jest.fn(async () => ({ id: 'msg-1' })), sendSystemTemplate: jest.fn(async () => ({ conversationId: 'conv-new' })) };
  const audit = { record: jest.fn() };
  const adminTables: string[] = [];
  // admin() is allowed ONLY for the invoice_events day marker (RLS refuses sales inserts there).
  const adminClient = { from(table: string) { adminTables.push(table); if (table !== 'invoice_events') throw new Error(`no service role for ${table}`); return client.from(table); } };
  const svc = new InvoiceWhatsAppService({ forUser: () => client, admin: () => adminClient } as any, social as any, audit as any);
  return { svc, social, audit, ops, adminTables, writes: (t: string) => ops.filter((x) => x.table === t && x.method === 'insert').map((x) => x.args[0]) };
}
const codeOf = async (p: Promise<unknown>) => { try { await p; return null; } catch (e: any) { return { status: e.getStatus?.(), body: e.getResponse?.() }; } };

describe('POST /invoices/:id/remind — WhatsApp through the Social Inbox', () => {
  afterEach(() => { ENV = { APP_PUBLIC_URL: 'https://app.raqmio.com', NODE_ENV: 'test' }; });

  it('inside the 24 h window: free-form text as the person, in the customer\'s existing chat; logged on the timeline + audit', async () => {
    const m = make({ conv: { id: 'conv-1', last_inbound_at: new Date(Date.now() - 2 * HOUR).toISOString() } });
    const r = await m.svc.send('t', 'u1', B, INV, 'reminder', { role: 'sales' });
    expect(r).toMatchObject({ sent: true, mode: 'text', conversationId: 'conv-1', messageId: 'msg-1', status: 'sent', alreadySentToday: false });
    const text = (m.social.send.mock.calls[0] as any[])[4] as string;
    expect(text).toContain('INV-0015');
    expect(text).toContain('https://app.raqmio.com/i/tok123');
    expect(m.social.sendSystemTemplate).not.toHaveBeenCalled();
    // The chat is looked up by the normalised number on THIS business's channel.
    const conv = m.ops.find((o) => o.table === 'social_conversations')!;
    expect(conv.filters).toEqual(expect.arrayContaining([['business_id', B], ['channel_id', 'wa-ch'], ['external_user_id', '201001234567']]));
    expect(m.writes('invoice_events')[0]).toMatchObject({ business_id: B, invoice_id: INV, type: 'delivered', channel: 'whatsapp', meta: expect.objectContaining({ kind: 'manual_reminder', mode: 'text' }) });
    expect(m.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'invoice.whatsapp_reminder', userId: 'u1' }));
  });

  it('outside the window (or no chat yet): the approved template with the 5 reminder params; the chat is created by the inbox', async () => {
    const m = make({ conv: { id: 'conv-1', last_inbound_at: new Date(Date.now() - 30 * HOUR).toISOString() } });
    const r = await m.svc.send('t', 'u1', B, INV, 'reminder');
    expect(r).toMatchObject({ sent: true, mode: 'template', conversationId: 'conv-new', status: 'queued' });
    expect(m.social.sendSystemTemplate).toHaveBeenCalledWith(expect.objectContaining({ businessId: B, channelId: 'wa-ch', to: '201001234567', template: 'payment_reminder', language: 'ar',
      params: ['Mona', 'INV-0015', expect.stringContaining('1,199.00 EGP'), '2026-12-20', 'https://app.raqmio.com/i/tok123'], customerId: 'c1' }));
    expect(m.social.send).not.toHaveBeenCalled();
  });

  it('no WhatsApp channel → 409 {code:whatsapp_not_connected, fallback:wa_link}; nothing sent', async () => {
    const m = make({ channels: [] });
    expect(await codeOf(m.svc.send('t', 'u1', B, INV, 'reminder'))).toEqual({ status: 409, body: expect.objectContaining({ code: 'whatsapp_not_connected', fallback: 'wa_link' }) });
    expect(m.social.send).not.toHaveBeenCalled();
    expect(m.social.sendSystemTemplate).not.toHaveBeenCalled();
  });

  it.each([
    ['paid', { status: 'paid' }, 'invoice_paid'], ['void', { status: 'void' }, 'invoice_void'], ['draft', { status: 'draft' }, 'invoice_draft'],
    ['no phone', { customer: { id: 'c1', name: 'Mona', phone: null } }, 'no_customer_phone'],
  ])('%s → 400 code %s', async (_n, over, code) => {
    const m = make({ invoice: { id: INV, invoice_number: 'INV-1', total: 10, amount_paid: 0, status: 'sent', public_share_token: 't', customer_id: 'c1', customer: { id: 'c1', name: 'M', phone: '01001234567' }, ...over } });
    expect(await codeOf(m.svc.send('t', 'u1', B, INV, 'reminder'))).toEqual({ status: 400, body: expect.objectContaining({ code }) });
  });

  it('outside the window without a template → template_missing; Meta template / limit errors keep their code', async () => {
    expect(await codeOf(make({ settings: { language: 'ar', whatsapp_template: null } }).svc.send('t', 'u1', B, INV, 'reminder')))
      .toEqual({ status: 400, body: expect.objectContaining({ code: 'template_missing' }) });
    const paused = make();
    paused.social.sendSystemTemplate.mockRejectedValue(new GraphError('Template paused', 132015, 400));
    expect(await codeOf(paused.svc.send('t', 'u1', B, INV, 'reminder'))).toEqual({ status: 400, body: expect.objectContaining({ code: 'template_not_approved' }) });
    const limited = make();
    limited.social.sendSystemTemplate.mockRejectedValue(new GraphError('Spam rate limit', 131056, 400));
    expect(await codeOf(limited.svc.send('t', 'u1', B, INV, 'reminder'))).toEqual({ status: 400, body: expect.objectContaining({ code: 'limit_reached' }) });
    expect(limited.writes('invoice_events')).toEqual([]);
  });

  it('idempotent per invoice per day', async () => {
    const m = make({ prior: [{ meta: { mode: 'template', conversation_id: 'conv-9' } }] });
    expect(await m.svc.send('t', 'u1', B, INV, 'reminder')).toMatchObject({ sent: true, alreadySentToday: true, conversationId: 'conv-9' });
    expect(m.social.sendSystemTemplate).not.toHaveBeenCalled();
    expect(m.writes('invoice_events')).toEqual([]);
  });

  it('A9 N1: the day marker is written with the service role pinned to the business (a sales user is not refused by RLS), so the next click never sends again', async () => {
    const m = make();
    await m.svc.send('t', 'sales-1', B, INV, 'reminder', { role: 'sales' });
    expect(new Set(m.adminTables)).toEqual(new Set(['invoice_events']));
    const marker = m.ops.find((o) => o.table === 'invoice_events' && o.method === 'insert')!;
    expect(marker.args[0]).toMatchObject({ business_id: B, invoice_id: INV, type: 'delivered', meta: expect.objectContaining({ kind: 'manual_reminder' }) });
    const dedupe = m.ops.find((o) => o.table === 'invoice_events' && o.method === 'select')!;
    expect(dedupe.filters).toEqual(expect.arrayContaining([['business_id', B], ['invoice_id', INV]]));
  });

  it('A9 nit: a double click sends one message', async () => {
    const m = make();
    const [a, b2] = await Promise.all([m.svc.send('t', 'u1', B, INV, 'reminder'), m.svc.send('t', 'u1', B, INV, 'reminder')]);
    expect(m.social.sendSystemTemplate.mock.calls.length + m.social.send.mock.calls.length).toBe(1);
    expect([a, b2].filter((r: any) => r.alreadySentToday)).toHaveLength(1);
  });

  it('roles outside owner/admin/accountant/sales → 403; production never sends a localhost link', async () => {
    expect((await codeOf(make().svc.send('t', 'u1', B, INV, 'reminder', { role: 'staff' })))?.status).toBe(403);
    ENV = { APP_PUBLIC_URL: 'http://localhost:3000', NODE_ENV: 'production' };
    const m = make();
    expect(await codeOf(m.svc.send('t', 'u1', B, INV, 'reminder'))).toEqual({ status: 503, body: expect.objectContaining({ code: 'public_url_misconfigured' }) });
    expect(m.social.sendSystemTemplate).not.toHaveBeenCalled();
    ENV = { APP_PUBLIC_URL: '', NODE_ENV: 'production' };
    expect((await codeOf(make().svc.send('t', 'u1', B, INV, 'reminder')))?.status).toBe(503);
  });

  it('G3 send-invoice wording; AI-sent reminders are audited as actor ai', async () => {
    const m = make({ conv: { id: 'conv-1', last_inbound_at: new Date().toISOString() } });
    await m.svc.send('t', 'u1', B, INV, 'invoice', { actor: 'ai' });
    expect((m.social.send.mock.calls[0] as any[])[4]).toContain('فاتورتك INV-0015');
    expect(m.writes('invoice_events')[0].meta).toMatchObject({ kind: 'invoice_whatsapp', actor: 'ai' });
    expect(m.audit.record).toHaveBeenCalledWith(expect.objectContaining({ userId: null, details: expect.objectContaining({ actor: 'ai', confirmedBy: 'u1' }) }));
  });

  it('waErrorCode follows Meta\'s documented codes', () => {
    expect(waErrorCode(new GraphError('x', 132001))).toBe('template_missing');
    expect(waErrorCode(new GraphError('x', 132016))).toBe('template_not_approved');
    expect(waErrorCode(new GraphError('x', 130429))).toBe('limit_reached');
    expect(waErrorCode(new GraphError('x', 131047))).toBe('window_closed');
  });
});

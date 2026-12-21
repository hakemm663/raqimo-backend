import { parseWebhook } from './webhook-parse';
import { waTarget } from './social.service';

// Shapes from Meta's "Business-scoped user IDs" doc: a user with a username and no shared phone number
// arrives with `from_user_id` and no `from`; `contacts[]` has `user_id` and no `wa_id`.
describe('WhatsApp business-scoped user ids (usernames)', () => {
  const payload = (msg: Record<string, unknown>, contact: Record<string, unknown>) => ({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: 'PN' }, contacts: [contact], messages: [msg] } }] }],
  });

  it('keeps a message that has only from_user_id, named from contacts[].user_id', () => {
    const p = parseWebhook(payload(
      { from_user_id: 'US.13491208655302741918', id: 'wamid.A', timestamp: '1749416383', type: 'text', text: { body: 'Heyy' } },
      { profile: { name: 'Hanen', username: 'hanen' }, user_id: 'US.13491208655302741918' },
    ));
    expect(p.inbound).toEqual([expect.objectContaining({ platform: 'whatsapp', channelExternalId: 'PN', userId: 'US.13491208655302741918', name: 'Hanen', externalId: 'wamid.A', body: 'Heyy' })]);
  });

  it('still prefers the phone number when Meta sends both', () => {
    const p = parseWebhook(payload(
      { from: '201000000000', from_user_id: 'EG.555', id: 'wamid.B', timestamp: '1', type: 'text', text: { body: 'hi' } },
      { profile: { name: 'Mona' }, wa_id: '201000000000', user_id: 'EG.555' },
    ));
    expect(p.inbound[0]).toMatchObject({ userId: '201000000000', name: 'Mona' });
  });

  it('drops a message with neither id', () => {
    expect(parseWebhook(payload({ id: 'wamid.C', type: 'text', text: { body: 'x' } }, {})).inbound).toEqual([]);
  });

  it('sends to a BSUID through `recipient`, to a phone through `to`', () => {
    expect(waTarget('US.13491208655302741918')).toEqual({ recipient: 'US.13491208655302741918' });
    expect(waTarget('US.ENT.11815799212886844830')).toEqual({ recipient: 'US.ENT.11815799212886844830' });
    expect(waTarget('201000000000')).toEqual({ to: '201000000000' });
  });
});

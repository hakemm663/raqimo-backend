import { parseWebhook } from './webhook-parse';

describe('parseWebhook — native chat events', () => {
  it('reads Messenger reactions and attachment links, ignores the Page itself', () => {
    const p = parseWebhook({ object: 'page', entry: [{ id: 'PAGE', messaging: [
      { sender: { id: 'U1' }, timestamp: 1, reaction: { mid: 'm1', action: 'react', reaction: 'love', emoji: '❤️' } },
      { sender: { id: 'U1' }, timestamp: 2, reaction: { mid: 'm1', action: 'unreact' } },
      { sender: { id: 'PAGE' }, timestamp: 3, reaction: { mid: 'm2', action: 'react', emoji: '👍' } },
      { sender: { id: 'U1' }, timestamp: 4, message: { mid: 'm3', attachments: [{ type: 'image', payload: { url: 'https://cdn.fb/x.jpg' } }] } },
    ] }] });
    expect(p.reactions).toEqual([
      { platform: 'messenger', channelExternalId: 'PAGE', externalId: 'm1', emoji: '❤️' },
      { platform: 'messenger', channelExternalId: 'PAGE', externalId: 'm1', emoji: null },
    ]);
    expect(p.inbound[0]).toMatchObject({ externalId: 'm3', kind: 'image', mediaUrl: 'https://cdn.fb/x.jpg' });
  });

  it('turns a WhatsApp reaction into a reaction, not a message', () => {
    const p = parseWebhook({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: 'PN' }, messages: [{ id: 'w2', from: '20100', type: 'reaction', reaction: { message_id: 'w1', emoji: '😂' } }] } }] }] });
    expect(p.inbound).toHaveLength(0);
    expect(p.reactions).toEqual([{ platform: 'whatsapp', channelExternalId: 'PN', externalId: 'w1', emoji: '😂' }]);
  });

  it('reads post comments/reactions from the Page feed and Instagram comments', () => {
    const fb = parseWebhook({ object: 'page', entry: [{ id: 'PAGE', changes: [
      { field: 'feed', value: { item: 'comment', verb: 'add', from: { id: 'U9', name: 'Salma' }, message: 'Price?', post_id: 'P_1' } },
      { field: 'feed', value: { item: 'reaction', verb: 'add', from: { id: 'PAGE', name: 'Us' }, reaction_type: 'like', post_id: 'P_1' } },
    ] }] });
    expect(fb.posts).toEqual([{ platform: 'messenger', channelExternalId: 'PAGE', item: 'comment', name: 'Salma', text: 'Price?', postId: 'P_1' }]);
    const ig = parseWebhook({ object: 'instagram', entry: [{ id: 'IG', changes: [{ field: 'comments', value: { id: 'c1', text: 'Nice', from: { username: 'lanc' }, media: { id: 'M1' } } }] }] });
    expect(ig.posts).toEqual([{ platform: 'instagram', channelExternalId: 'IG', item: 'comment', name: '@lanc', text: 'Nice', postId: 'M1' }]);
  });
});

import { friendlyGraphError, graphReason, HUMAN_AGENT_CODE, needsReconnect } from './meta';
import { replyLanguage } from '../../common/language';
import { EmailService } from '../../email/email.service';

describe('Meta errors that are not a broken channel', () => {
  it('a refused HUMAN_AGENT reply explains the 24h rule and never asks to reconnect', () => {
    expect(graphReason(HUMAN_AGENT_CODE)).toBe('human_agent_not_approved');
    expect(needsReconnect(HUMAN_AGENT_CODE)).toBe(false);
    expect(friendlyGraphError(HUMAN_AGENT_CODE)).toMatch(/Human Agent/);
    expect(friendlyGraphError(HUMAN_AGENT_CODE)).not.toMatch(/Reconnect/i);
  });

  it('WhatsApp #131037 (555 number daily cap) explains the 5-per-24h limit, not reconnect', () => {
    expect(graphReason(131037)).toBe('display_name_pending');
    expect(needsReconnect(131037)).toBe(false);
    expect(friendlyGraphError(131037)).toMatch(/5 messages in any 24 hours/);
  });

  it('a real missing permission still asks to reconnect', () => {
    expect(needsReconnect(10)).toBe(true);
    expect(needsReconnect(190)).toBe(true);
  });
});

describe('replyLanguage', () => {
  it('follows the words, not the business', () => {
    expect(replyLanguage('Do you build websites?')).toBe('en');
    expect(replyLanguage('عايز اعرف الأسعار')).toBe('ar');
  });
  it('uses the fallback only when there are no letters', () => {
    expect(replyLanguage('?', 'en')).toBe('en');
    expect(replyLanguage('?')).toBeUndefined();
    expect(replyLanguage('How much?', 'ar')).toBe('en');
  });
  it('reads Franco-Arabic (Arabic in Latin letters) as Arabic, like the agent', () => {
    expect(replyLanguage('3ayez a3raf el se3r')).toBe('ar');
    expect(replyLanguage('ezayak, bkam el wagba?')).toBe('ar');
    expect(replyLanguage('Is the family meal available today?')).toBe('en');
  });
});

describe('EmailService.mailjetReason', () => {
  it('names the cause and masks every address', () => {
    const body = JSON.stringify({ Messages: [{ Status: 'error', Errors: [{ ErrorIdentifier: 'send-0001', ErrorMessage: 'Sender no-reply@raqmio.com is not validated', StatusCode: 401 }] }] });
    const r = EmailService.mailjetReason(body)!;
    expect(r).toContain('send-0001');
    expect(r).toContain('not validated');
    expect(r).not.toContain('raqmio.com');
  });
  it('tolerates non-JSON', () => expect(EmailService.mailjetReason('<html>')).toBeNull());
});

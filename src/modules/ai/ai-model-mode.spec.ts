import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AskDto } from './ai.dto';
import { allowedActions, askOptions } from './ai-policy';

/** The chat's model menu, effort and Ask/Act mode: allowlisted at the DTO, mapped for the agent. */
const errorsFor = async (body: Record<string, unknown>) =>
  (await validate(plainToInstance(AskDto, { question: 'How much did I spend?', ...body }))).map((e) => e.property);

describe('AskDto — model / effort / mode allowlist', () => {
  it.each(['auto', 'pro', 'fast'])('accepts model=%s', async (model) => {
    expect(await errorsFor({ model })).toEqual([]);
  });
  it.each(['openai/gpt-oss-120b', 'gpt-4o', 'PRO', '', 'pro; drop'])('refuses model=%p (never a free string)', async (model) => {
    expect(await errorsFor({ model })).toContain('model');
  });
  it.each(['low', 'medium', 'high'])('accepts effort=%s', async (effort) => {
    expect(await errorsFor({ effort })).toEqual([]);
  });
  it.each(['max', 'none', 3])('refuses effort=%p', async (effort) => {
    expect(await errorsFor({ effort })).toContain('effort');
  });
  it.each(['ask', 'act'])('accepts mode=%s', async (mode) => {
    expect(await errorsFor({ mode })).toEqual([]);
  });
  it('refuses an unknown mode', async () => {
    expect(await errorsFor({ mode: 'auto-execute' })).toContain('mode');
  });
  it('keeps all three optional (older clients)', async () => {
    expect(await errorsFor({})).toEqual([]);
  });
});

describe('askOptions', () => {
  it('maps pro/fast to the agent model ids and leaves auto to the agent default', () => {
    expect(askOptions({ model: 'pro' }, 'owner').agentChoice).toEqual({ model: 'openai/gpt-oss-120b' });
    expect(askOptions({ model: 'fast' }, 'owner').agentChoice).toEqual({ model: 'openai/gpt-oss-20b' });
    expect(askOptions({ model: 'auto' }, 'owner').agentChoice).toEqual({});
    expect(askOptions({}, 'owner').agentChoice).toEqual({});
  });
  it('passes the effort through', () => {
    expect(askOptions({ effort: 'high' }, 'owner').agentChoice).toEqual({ effort: 'high' });
  });
  it('ask mode gives the agent no actions, even for an owner', () => {
    expect(askOptions({ mode: 'ask' }, 'owner').allowed).toEqual([]);
  });
  it('act mode (and the default) keeps the role allowance', () => {
    const owner = allowedActions('owner');
    expect(owner.length).toBeGreaterThan(0);
    expect(askOptions({ mode: 'act' }, 'owner').allowed).toEqual(owner);
    expect(askOptions({}, 'owner').allowed).toEqual(owner);
    expect(askOptions({ mode: 'act' }, 'viewer').allowed).toEqual(allowedActions('viewer'));
  });
});

import { expect, it, vi } from 'vitest';
import type { Cli } from '../../src/workstation/conversation/adapters/contract.js';
import { createTypingGuard, type TypingState } from '../../src/workstation/local/h2a/runtime/remote-agent/typing-guard.js';
import { controls, identity, settle } from './fixtures/control-link.js';

const base64 = (text: string) => Buffer.from(text).toString('base64');

async function typing(tool: Cli | null | undefined = 'codex') {
  const write = vi.fn(async () => {});
  const state = vi.fn(async (): Promise<TypingState> => ({}));
  const typingGuard = createTypingGuard({ agreed: () => tool, state });
  const link = controls({ write }, { typingGuard } as object);
  link.acquire();
  await settle();
  let inSeq = 0;
  async function type(text: string) {
    link.send({ ...identity, ch: 2, v: 1, s: 1, t: 'term.in', epoch: 1, inSeq: ++inSeq, ackThrough: 0, origin: 'user', dataB64: base64(text) });
    await settle();
    const { result, reason } = link.frames.at(-1)!;
    return reason ?? result;
  }
  return { ...link, write, state, type, typed: () => write.mock.calls.map(call => (call as unknown[])[1]) };
}

it('checks before the text and again before its Return: a question opened between them gets nothing', async () => {
  const { state, type, typed } = await typing();
  expect(await type('hello there')).toBe('applied');
  state.mockResolvedValueOnce({ refused: 'question-open' });
  expect(await type('\r')).toBe('question-open');
  expect(typed()).toEqual(['hello there']);
  expect(await type('\r')).toBe('applied');
  expect(state).toHaveBeenCalledTimes(3);
  expect(await type('\r')).toBe('applied');
  expect(state).toHaveBeenCalledTimes(3);
});

it('types nothing when the control or the share goes during the check', async () => {
  const { state, type, typed, release, withShareAllowed } = await typing();
  withShareAllowed.mockReturnValueOnce({ allowed: false, reason: 'excluded' });
  expect(await type('hello')).toBe('excluded');
  const answer = Promise.withResolvers<TypingState>();
  state.mockReturnValueOnce(answer.promise);
  const sent = type('hello');
  release(1);
  answer.resolve({});
  await sent;
  await settle();
  expect(typed()).toEqual([]);
});

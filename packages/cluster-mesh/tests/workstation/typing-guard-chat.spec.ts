import { expect, it, vi } from 'vitest';
import type { Cli } from '../../src/workstation/conversation/adapters/contract.js';
import type { ClaudeSession } from '../../src/workstation/conversation/claude-session.js';
import { isTrunkRecord as link } from '../../src/workstation/link/types.js';
import { isTrunkRecord as local } from '../../src/workstation/local/h2a/runtime/remote-agent/types.js';
import { createTypingGuard, createTypingState, TYPING_CHECK_MS, type TypingState } from '../../src/workstation/local/h2a/runtime/remote-agent/typing-guard.js';

const target = { sid: 'sid', generation: 'g', incarnation: 'i', pid: 42, shareRevision: 'revision' };

function guarded(tool: Cli | null = 'claude') {
  const state = vi.fn(async (): Promise<TypingState> => ({ last: 'before' }));
  const guard = createTypingGuard({ agreed: () => tool, state });
  /** What the terminal gets: the code of a refusal, nothing, or the text. */
  async function type(text: string, chat = true) {
    const verdict = await guard(target, text, chat);
    if (verdict.refused) return verdict.refused;
    if (verdict.waits) return 'nothing';
    verdict.note('writing');
    verdict.note('applied');
    return text;
  }
  return { state, type };
}

it('never refuses nor reads anything for Claude without the field, whatever is open', async () => {
  const { state, type } = guarded();
  state.mockResolvedValue({ refused: 'question-open' });
  for (const text of ['hello', '/clear', '!ls', 'a\nb', '\x1b[200~a\nb\x1b[201~', ' \x1b', 'x'.repeat(4096), '1', '\r']) {
    expect(await type(text, false)).toBe(text);
  }
  expect(state).not.toHaveBeenCalled();
});

it('takes every form of text for Claude with the field, except while a question is open', async () => {
  const { state, type } = guarded();
  for (const text of ['/clear', '!ls', 'see @src', 'a\nb', '\x1b[200~a\nb\x1b[201~', '1']) {
    expect(await type(text)).toBe(text);
    expect(await type('\r')).toBe('\r');
  }
  state.mockResolvedValue({ refused: 'question-open' });
  for (const text of ['hello', '1', '\r']) expect(await type(text)).toBe('question-open');
});

it('types the same text once for Claude, joins another one as today, and keeps the equal parts of a long one', async () => {
  const { state, type } = guarded();
  expect(await type('hello')).toBe('hello');
  expect(await type('hello')).toBe('nothing');
  expect(await type('other')).toBe('other');
  state.mockResolvedValueOnce({});
  expect(await type('other')).toBe('other');
  const part = 'x'.repeat(4096);
  expect([await type(part), await type(part)]).toEqual([part, part]);
});

it('checks one character of the chat for Codex, and refuses the chat of a tool without a reader', async () => {
  const codex = guarded('codex');
  codex.state.mockResolvedValueOnce({ refused: 'session-busy' });
  expect(await codex.type('1')).toBe('session-busy');
  expect(await codex.type('1')).toBe('1');
  expect(await guarded(null).type('hello')).toBe('state-unknown');
  expect(await createTypingState({ installed: async () => true })(target, 'agy')).toEqual({ refused: 'state-unknown' });
});

it('reads the record of Claude, and lets the text pass when it cannot', async () => {
  const session: ClaudeSession = { pid: 42, cwd: '/work', procStart: '7', sessionId: 'session-one', status: 'busy', transcript: null };
  const findClaude = vi.fn(async (): Promise<ClaudeSession | null> => session);
  const check = () => createTypingState({ installed: async () => false, findClaude })(target, 'claude');
  expect(await check()).toEqual({ last: '' });
  for (const waitingFor of ['permission prompt', 'input needed']) {
    findClaude.mockResolvedValueOnce({ ...session, status: 'waiting', waitingFor, statusUpdatedAt: 1 });
    expect(await check()).toEqual({ refused: 'question-open' });
  }
  findClaude.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('unreadable'));
  expect([await check(), await check()]).toEqual([{}, {}]);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    findClaude.mockReturnValueOnce(new Promise(() => {}));
    const late = check();
    await vi.advanceTimersByTimeAsync(TYPING_CHECK_MS);
    expect(await late).toEqual({});
  } finally { vi.useRealTimers(); }
});

it.each([['link', link], ['local', local]] as const)('admits the field in the %s record only as true', (_, admits) => {
  const record = { v: 1, t: 'term.in', ch: 2, s: 1, sid: 'sid', generation: 'g', incarnation: 'i', epoch: 1, inSeq: 1,
    ackThrough: 0, origin: 'user', dataB64: 'YQ==' };
  expect([record, { ...record, chat: true }, { ...record, chat: false }].map(item => admits(item))).toEqual([true, true, false]);
});

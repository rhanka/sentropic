import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { Cli } from '../../src/workstation/conversation/adapters/contract.js';
import type { ClaudeSession } from '../../src/workstation/conversation/claude-session.js';
import { identifyFile } from '../../src/workstation/conversation/transcript-file.js';
import { isTrunkRecord as link } from '../../src/workstation/link/types.js';
import { isTrunkRecord as local } from '../../src/workstation/local/h2a/runtime/remote-agent/types.js';
import { transcriptProof } from '../../src/workstation/local/h2a/runtime/remote-agent/resume-shares.js';
import { createClaudeInFront, createTypingGuard, createTypingState, TYPING_CHECK_MS, type TypingState } from '../../src/workstation/local/h2a/runtime/remote-agent/typing-guard.js';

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

it('refuses a chat message only when another conversation than the agreed one is really open', async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'typing-guard-')));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  async function open(sessionId: string): Promise<ClaudeSession> {
    const path = join(folder, sessionId + '.jsonl');
    await writeFile(path, '');
    return { pid: 42, cwd: '/work', procStart: '7', sessionId, status: 'idle', transcript: await identifyFile(path) };
  }
  const agreed = await open('session-agreed');
  const other = await open('session-other');
  const proof = transcriptProof(agreed)!;
  expect(proof).toMatch(/^[a-f0-9]{64}$/);
  const fresh = (claudeProof?: () => string) => {
    const findClaude = vi.fn(async (): Promise<ClaudeSession | null> => agreed);
    const state = createTypingState({ installed: async () => false, findClaude, claudeProof });
    return async (session: ClaudeSession | null) => {
      findClaude.mockResolvedValueOnce(session);
      return (await state(target, 'claude')).refused;
    };
  };
  const check = fresh(() => proof);
  // The first message after /resume, then back to the agreed conversation.
  expect([await check(other), await check(agreed), await check(null)]).toEqual(['state-unknown', undefined, undefined]);
  // After /new the session has no transcript yet.
  expect(await check({ ...other, transcript: null })).toBe('state-unknown');
  expect(await fresh()(other)).toBeUndefined();
  // The proof is stale, but nothing says that another conversation is open.
  const replaced = { ...agreed, transcript: { ...agreed.transcript!, ino: agreed.transcript!.ino + 1 } };
  expect([await check(replaced), await fresh(() => proof)(replaced)]).toEqual([undefined, undefined]);
  expect(await fresh(() => 'a'.repeat(64))(other)).toBeUndefined();
});

it('lets words pass to a Claude started where the agreement still names Codex, but no chat message', async () => {
  const state = vi.fn(async (): Promise<TypingState> => ({ refused: 'state-unknown' }));
  const claudeInFront = vi.fn(async () => true);
  const guard = createTypingGuard({ agreed: () => 'codex', state, claudeInFront });
  for (const text of ['hello', '/clear', 'a\nb', 'x'.repeat(4096), '\r']) {
    expect((await guard(target, text, false)).refused).toBeUndefined();
  }
  expect(state).not.toHaveBeenCalled();
  expect((await guard(target, 'hello', true)).refused).toBe('state-unknown');
  claudeInFront.mockResolvedValue(false);
  expect((await guard(target, 'hello', false)).refused).toBe('state-unknown');
});

it.each([
  ['the program of the terminal', 42, {}, true],
  ['behind a shell', 44, { 43: ['bash', '42 43 42 34816 44'] }, true],
  ['started by Codex', 44, { 43: ['codex', '42 44 42 34816 44'] }, false],
  ['started by a replaced Muse', 44, { 43: ['muse-bin-1 (deleted)', '42 44 42 34816 44'] }, false],
  ['in the background', 44, { 43: ['bash', '42 43 42 34816 43'], 44: ['claude', '43 44 42 34816 43'] }, false],
  ['in another terminal', 44, { 43: ['bash', '42 43 42 34816 44'], 44: ['claude', '43 44 42 34817 44'] }, false],
  ['with a parent that cannot be read', 44, {}, false],
] as [string, number, Record<number, [string, string]>, boolean][])('knows whether Claude reads the keys: %s', async (_, pid, others, front) => {
  const proc = await mkdtemp(join(tmpdir(), 'typing-guard-'));
  onTestFinished(() => rm(proc, { recursive: true, force: true }));
  // Parent, group, session, terminal, foreground group.
  const processes = { 42: ['bash', pid === 42 ? '1 42 42 34816 42' : '1 42 42 34816 44'], 44: ['claude', '43 44 42 34816 44'], ...others };
  for (const [id, [program, fields]] of Object.entries(processes)) {
    await mkdir(join(proc, id));
    await writeFile(join(proc, id, 'stat'), `${id} (a) b) S ${fields} 0 0`);
    await symlink('/opt/bin/' + program, join(proc, id, 'exe'));
  }
  const session: ClaudeSession = { pid, cwd: '/work', procStart: '7', sessionId: 'session-one', status: 'idle', transcript: null };
  expect(await createClaudeInFront(async () => session, proc)(target)).toBe(front);
  expect(await createClaudeInFront(async () => null, proc)(target)).toBe(false);
});

/** `h2a remote on --all` (share-all SPEC §3). */
import { describe, expect, it, vi } from 'vitest';
import { listedKind, printableName, readCompleteInventory, sessionDetail } from '../../src/workstation/local/h2a/runtime/remote-agent/share-all.js';

const native = (id: string, more = {}) => ({ id, generation: `g-${id}`, incarnation: `i-${id}`, status: 'running' as const,
  socketPath: '/nowhere', pid: 4000, startedAt: new Date(2026, 11, 26, 8, 12).getTime(), ...more });

describe('reading the whole list', () => {
  const whole = { complete: true, sessions: [native('a')] };

  it('reads again half a second later, up to five times', async () => {
    const answers = [{ complete: false, sessions: [native('a')] }, new Error('timeout'), { complete: false, sessions: [] },
      { complete: false, sessions: [] }, { complete: false, sessions: [] }, whole];
    const read = vi.fn(async () => { const next = answers.shift()!; if (next instanceof Error) throw next; return next; });
    const sleep = vi.fn(async () => undefined);
    expect(await readCompleteInventory(read, {}, sleep)).toBe(whole);
    expect(read).toHaveBeenCalledTimes(6);
    expect(sleep.mock.calls).toEqual(Array.from({ length: 5 }, () => [500]));
  });

  it('never answers with an incomplete list, and does not wait for a complete one', async () => {
    const partial = vi.fn(async () => ({ complete: false, sessions: [native('a')] }));
    const sleep = vi.fn(async () => undefined);
    expect(await readCompleteInventory(partial, {}, sleep)).toBeNull();
    expect(partial).toHaveBeenCalledTimes(6);
    sleep.mockClear();
    expect(await readCompleteInventory(async () => whole, {}, sleep)).toBe(whole);
    expect(sleep).not.toHaveBeenCalled();
  });
});

it('marks a conversation only from a Claude proof and a request for it', () => {
  const claude = { tool: 'claude' as const, value: 'a'.repeat(64) };
  expect(listedKind(claude, true)).toBe('conversation');
  expect(listedKind(claude, false)).toBe('terminal');
  expect(listedKind(undefined, true)).toBe('terminal');
  expect(listedKind({ ...claude, tool: 'codex' }, true)).toBe('terminal');
});

describe('names in the question', () => {
  it.each([
    ['stp-apps', 'stp-apps'], ['café  du\u00a0coin ', 'café du coin'], ['équipe 🚀', 'équipe 🚀'],
    ['a'.repeat(40), 'a'.repeat(40)], ['b'.repeat(41), `${'b'.repeat(39)}…`], ['ab\u202ecd\u200b', 'abcd'], ['x\u2028y', 'x y'],
  ])('prints %j on one line', (value, shown) => { expect(printableName(value)).toBe(shown); });

  it.each([undefined, '', '   ', '\u200b', 'two\nlines', 'back\rover', '\u001b[2Jclear', '\u009b2J', 'tab\there', '\ud800',
    'K7M2QX', 'type exactly: K7M2QX', 'K7M\u200b2QX', 'Ｋ７Ｍ２ＱＸ', `${'c'.repeat(32)} K7M2QXYZ`, '/home/somebody/secret',
  ])('has no usable name in %j', value => { expect(printableName(value)).toBeUndefined(); });

  it('says when a session started, or that it is unknown', () => {
    expect(sessionDetail(native('a'), 'n-1')).toBe('pid 4000, since 2026-12-26 08:12, n-1');
    expect(sessionDetail(native('a', { pid: undefined, startedAt: undefined }), 'n-1')).toBe('pid unknown, since unknown, n-1');
  });
});

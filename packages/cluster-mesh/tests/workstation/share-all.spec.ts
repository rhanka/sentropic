/** `h2a remote on --all` (share-all SPEC §3). */
import { describe, expect, it, vi } from 'vitest';
import { nativeCatalogueSid, presenceCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import { listedKind, listSessions, printableName, readCompleteInventory, sessionDetail } from '../../src/workstation/local/h2a/runtime/remote-agent/share-all.js';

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

it('marks a conversation only from a proof and a request for it', () => {
  const claude = { tool: 'claude' as const, value: 'a'.repeat(64) };
  expect(listedKind(claude, true)).toBe('conversation');
  expect(listedKind(claude, false)).toBe('terminal');
  expect(listedKind(undefined, true)).toBe('terminal');
  expect(listedKind({ ...claude, tool: 'codex' }, true)).toBe('conversation');
});

describe('names in the question', () => {
  it.each([
    ['stp-apps', 'stp-apps'], ['claude-b', 'claude-b'], ['café  du\u00a0coin ', 'café du coin'], ['équipe 🚀', 'équipe 🚀'],
    ['a'.repeat(40), 'a'.repeat(40)], ['b'.repeat(41), `${'b'.repeat(39)}…`], ['ab\u202ecd\u200b', 'abcd'], ['x\u2028y', 'x y'],
  ])('prints %j on one line', (value, shown) => { expect(printableName(value)).toBe(shown); });

  it.each([undefined, '', '   ', '\u200b', 'two\nlines', 'back\rover', '\u001b[2Jclear', '\u009b2J', 'tab\there', '\ud800',
    'K7M2QX', 'k7m2qx', 'my backup', 'ｋ７ｍ２ｑｘ', 'claude k7m2qx', 'type exactly: K7M2QX', 'K7M\u200b2QX', 'Ｋ７Ｍ２ＱＸ', `${'c'.repeat(32)} K7M2QXYZ`, '/home/somebody/secret',
  ])('has no usable name in %j', value => { expect(printableName(value)).toBeUndefined(); });

  it('says when a session started, or that it is unknown', () => {
    expect(sessionDetail(native('a'), 'n-1')).toBe('pid 4000, since 2026-12-26 08:12, n-1');
    expect(sessionDetail(native('a', { pid: undefined, startedAt: undefined }), 'n-1')).toBe('pid unknown, since unknown, n-1');
  });
});

describe('which sessions are listed', () => {
  const started = '2026-12-29T10:00:00.000Z';
  const sid = nativeCatalogueSid;
  const presence = (id: string, more = {}) => ({ sessionId: `p-${id}`, heartbeatAt: new Date().toISOString(), state: 'live',
    host: 'claude', name: `name-${id}`, workspace: { label: 'folder' }, launchContext: { nativePty: { session: id } }, ...more }) as never;
  const list = (sessions: ReturnType<typeof native>[], more: Partial<Parameters<typeof listSessions>[0]> = {}) => listSessions({
    inventory: { complete: true, sessions }, presences: [], shares: { version: 1, entries: [] }, exclusions: { version: 2, entries: [] },
    keptFolders: [], agentStartedAt: started, liveChat: true, env: {}, find: async () => null, ...more });
  const labels = (items: readonly { label: string }[]) => items.map(item => item.label);

  it('names every running session once and leaves the others out', async () => {
    const result = await list([native('a'), native('a.h2a'), native('gone', { status: 'exited' }), native('twice'), native('twice', { socketPath: '/b' }),
      native('no'), native('off'), native('alias'), native('odd', { incarnation: '' })], {
      presences: [presence('a'), presence('alias')],
      exclusions: { version: 2, entries: [sid('no'), presenceCatalogueSid('p-alias')].map(id => ({ sid: id, updatedAt: started })) },
      shares: { version: 4, entries: [], withdrawnSids: [sid('off')] } });
    expect(labels(result.toShare)).toEqual(['name-a (folder)']);
    expect(result.leftOut).toEqual(['twice (same identifier on several terminals)', 'no (excluded)', 'off (stopped one by one)',
      'name-alias (excluded)', 'odd (no verified terminal)']);
  });

  it('never assumes Claude for a tool nobody or two presences name', async () => {
    const result = await list([native('own', { cliHost: 'codex' }), native('one'), native('two'), native('none')], {
      presences: [presence('own'), presence('one', { host: 'muse' }), presence('two'), presence('two', { sessionId: 'p-other', host: 'codex' })] });
    expect(result.toShare.map(item => [item.tool, item.kind])).toEqual(
      [['codex', 'terminal'], ['muse', 'terminal'], [null, 'terminal'], [null, 'terminal']]);
  });

  it('lists an older, moved or replaced share again, and keeps a current one', async () => {
    const entry = (id: string, more = {}) => ({ sid: sid(id), hostGeneration: `g-${id}`, incarnation: `i-${id}`,
      optedInAt: '2026-12-29T10:00:01.000Z', shareRevision: 'r', ...more });
    const early = { optedInAt: '2026-12-29T09:59:59.000Z' };
    const entries = [entry('current'), entry('old', early), entry('moved', { priorSids: [sid('before')] }),
      entry('replaced', { incarnation: 'other' }), entry('talk', { ...early, historyRevision: 'r' })];
    const result = await list(['current', 'old', 'moved', 'replaced', 'talk', 'new'].map(id => native(id)), { shares: { version: 4, entries } as never });
    expect(labels(result.alreadyShared)).toEqual(['current', 'talk']);
    expect(labels(result.toShare)).toEqual(['old', 'moved', 'replaced', 'new']);
  });
});

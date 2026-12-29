import { expect, it, onTestFinished, vi } from 'vitest';
import type { Adapter, Binding, Cli, Item, Page, Probe, Root, Source } from '../../src/workstation/conversation/adapters/contract.js';
import { captureShareIdentity } from '../../src/workstation/local/h2a/runtime/remote-agent/launch-share.js';
import { createTypingState, TYPING_CHECK_MS } from '../../src/workstation/local/h2a/runtime/remote-agent/typing-guard.js';

const target = { sid: 'sid', generation: 'g', incarnation: 'i', pid: 42, shareRevision: 'revision' };
const root: Root = { sid: 'sid', identity: captureShareIdentity(target, 'revision'), pid: 42, start: '7', uid: 1000 };
const bound = (nativeId = 'one'): Probe => ({ state: 'bound', alone: true, binding: { root, cli: 'codex', pid: 43, start: '8',
  cwd: '/work', nativeId, sourceKey: 'key', version: '1' } });

const unknown = { refused: 'state-unknown' };
const page = (...keys: string[]): Page => ({ cursor: '', partial: false, items: keys.flatMap<Item>(key => [
  { kind: 'user', key, turn: key, text: 'same words' }, { kind: 'text', key: key + '-answer', turn: key, text: 'yes' }]) });
function setup(state: Awaited<ReturnType<Source['summary']>>['state'] = 'idle') {
  const summary = vi.fn<Source['summary']>(async () => ({ state }));
  const snapshot = vi.fn<Source['snapshot']>(async () => page('first', 'second'));
  const close = vi.fn(async () => {});
  const probe = vi.fn<Adapter['probe']>(async () => bound());
  const open = vi.fn(async () => ({ summary, snapshot, close }) as Partial<Source> as Source);
  const inspect = vi.fn(async (): Promise<Root | null> => root);
  const installed = vi.fn(async (_target: unknown, binding: Binding) => binding.nativeId === 'one');
  const check = createTypingState({ installed, inspect, adapterFor: async tool => ({ cli: tool, probe, open }) });
  return { summary, snapshot, close, probe, open, inspect, installed, check: (tool: Cli = 'codex', address = target) => check(address, tool) };
}
it('lets a text through when the only conversation loaded is the agreed one, and its turn is over', async () => {
  const { check, probe, installed, inspect, close } = setup();
  expect(await check()).toEqual({ last: 'second', turn: 'second' });
  expect(inspect).toHaveBeenCalledWith('sid', root.identity, 42);
  expect(probe.mock.calls.map(([, prior]) => prior?.nativeId)).toEqual([undefined, 'one']);
  expect([installed.mock.calls.length, close.mock.calls.length]).toEqual([2, 1]);
});

it.each([['busy', 'session-busy'], ['waiting', 'question-open'], ['unknown', 'state-unknown']] as const)(
  'refuses while the conversation is %s', async (state, refused) => { expect(await setup(state).check()).toEqual({ refused }); });

it('says when there is no message yet, and refuses a reader that lost its file', async () => {
  const { check, snapshot } = setup();
  snapshot.mockResolvedValueOnce(page());
  expect(await check()).toEqual({ last: '' });
  snapshot.mockResolvedValueOnce({ ...page(), items: [{ kind: 'end', key: 'end', turn: 'long', reason: 'stop' }] });
  expect(await check()).toEqual({ last: '', turn: 'long' });
  snapshot.mockResolvedValueOnce({ items: [{ kind: 'gap', key: 'gap', turn: 'gap' }], cursor: '', partial: true });
  expect(await check()).toEqual(unknown);
});

it.each([false, undefined])('refuses when the reader does not say that one conversation is loaded (%s)', async alone => {
  const { check, probe, open } = setup();
  probe.mockResolvedValue({ ...bound(), alone } as Probe);
  expect(await check()).toEqual(unknown);
  expect(open).not.toHaveBeenCalled();
});

it('refuses when a second conversation, another one or another process appears during the read', async () => {
  const { check, probe, inspect } = setup();
  for (const later of [{ ...bound(), alone: false } as Probe, bound('two'), { state: 'changed' } as const]) {
    probe.mockResolvedValueOnce(bound()).mockResolvedValueOnce(later);
    expect(await check()).toEqual(unknown);
  }
  inspect.mockResolvedValueOnce(root).mockResolvedValueOnce(root).mockResolvedValueOnce({ ...root, start: '9' });
  expect(await check()).toEqual(unknown);
});

it('refuses without a proof, for another conversation or tool, and without a process or a share', async () => {
  const { check, probe } = setup();
  for (const other of [{ state: 'absent' }, { state: 'ambiguous' }, { state: 'unsupported' }, bound('two')] as Probe[]) {
    probe.mockResolvedValueOnce(other);
    expect(await check()).toEqual(unknown);
  }
  for (const tool of ['agy', 'vibe'] as const) expect(await setup().check(tool)).toEqual(unknown);
  for (const gone of [{ pid: 0 }, { shareRevision: '' }]) expect(await setup().check('codex', { ...target, ...gone })).toEqual(unknown);
});

it('refuses when a reader fails, and after two seconds without an answer', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { check, probe, summary } = setup();
  summary.mockRejectedValueOnce(new Error('unreadable'));
  expect(await check()).toEqual(unknown);
  probe.mockClear();
  probe.mockReturnValue(new Promise(() => {}));
  const done = vi.fn();
  void check().then(done);
  await vi.advanceTimersByTimeAsync(TYPING_CHECK_MS - 1);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(done).toHaveBeenCalledExactlyOnceWith(unknown);
  expect(probe.mock.calls[0]![2].aborted).toBe(true);
});

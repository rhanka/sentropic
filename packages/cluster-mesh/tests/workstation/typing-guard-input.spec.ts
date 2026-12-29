import { expect, it, onTestFinished, vi } from 'vitest';
import { HISTORY_CONSENT } from '../../src/workstation/conversation/consent.js';
import type { Cli } from '../../src/workstation/conversation/adapters/contract.js';
import { nativeCatalogueSid } from '../../src/workstation/link/index.js';
import { createCatalogueProjector } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { setShareOptIn } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { createTypingGuard, type TypingState } from '../../src/workstation/local/h2a/runtime/remote-agent/typing-guard.js';
import { controls, identity, settle } from './fixtures/control-link.js';
import { holdControl } from './fixtures/held-control.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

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

it('refuses each state, a text that is not plain and the stop of the page, and lets keys pass', async () => {
  const { state, type, typed } = await typing('vibe');
  for (const refused of ['session-busy', 'state-unknown'] as const) {
    state.mockResolvedValueOnce({ refused });
    expect(await type('hello')).toBe(refused);
  }
  expect(await type('/clear')).toBe('text-not-plain');
  expect(await type(' \x1b')).toBe('state-unknown');
  expect(state).toHaveBeenCalledTimes(2);
  for (const key of ['1', '\x1b[A', '\x1b', '\x03', '\r']) expect(await type(key)).toBe('applied');
  expect(typed()).toEqual(['1', '\x1b[A', '\x1b', '\x03', '\r']);
  state.mockRejectedValueOnce(new Error('lost'));
  expect(await type('hello')).toBe('state-unknown');
});

it.each(['the end', 'x', '\n'])('refuses the end of a text that was cut in two (%j)', async end => {
  const { type, typed } = await typing('muse');
  expect(await type('x'.repeat(4096))).toBe('text-not-plain');
  expect(await type(end)).toBe('text-not-plain');
  expect(await type('hello')).toBe('applied');
  expect(typed()).toEqual(['hello']);
});

it.each(['claude', 'agy', null] as const)('does not look at the bytes for %s', async tool => {
  const { state, type } = await typing(tool);
  for (const text of ['/clear', 'a\nb', ' \x1b', 'x'.repeat(4096), '\r']) expect(await type(text)).toBe('applied');
  expect(state).not.toHaveBeenCalled();
});

it.each(['codex', undefined] as const)('is asked in the real wiring, from the agreement of the owner (%s)', async tool => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const box = createRemoteAgentSandbox();
  const native = { id: 'demo', generation: 'g', incarnation: 'i', socketPath: '/demo', status: 'running' as const };
  const watch = createCatalogueProjector({ ...box, readPresences: () => [],
    readNativeInventory: async () => ({ complete: true, sessions: [native] }) });
  onTestFinished(() => { watch.stopWatch(); vi.useRealTimers(); box.dispose(); });
  const share = setShareOptIn({ ...box, sid: nativeCatalogueSid('demo'), hostGeneration: 'g', incarnation: 'i', liveChat: true,
    historyConsent: HISTORY_CONSENT, ...(tool && { captureConsent: { tool, proof: 'a'.repeat(64) } }) });
  if (!share.ok) throw new Error(share.message);
  watch.startWatch(() => {});
  await vi.advanceTimersByTimeAsync(0);
  const { bridge, key, port } = await holdControl(box, watch, native, share.entry.shareRevision);
  bridge.onRecord!(2, { ...key, dataB64: base64('hello') });
  await vi.advanceTimersByTimeAsync(0);
  bridge.onRecord!(2, { ...key, inSeq: 2 });
  await vi.advanceTimersByTimeAsync(0);
  expect(port.write.mock.calls.map(call => call[1])).toEqual(tool ? ['a'] : ['hello', 'a']);
});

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
  const state = vi.fn(async (): Promise<TypingState> => ({ last: 'before' }));
  const typingGuard = createTypingGuard({ agreed: () => tool, state });
  const link = controls({ write }, { typingGuard } as object);
  link.acquire();
  await settle();
  let inSeq = 0;
  let epoch = 1;
  async function again() {
    link.input.onChannelClose(2, 'peer-close');
    await settle();
    link.attach(2);
    link.acquire();
    await settle();
    epoch++;
    inSeq = 0;
  }
  async function type(text: string, chat?: true) {
    link.send({ ...identity, ch: 2, v: 1, s: 1, t: 'term.in', epoch, inSeq: ++inSeq, ackThrough: 0, origin: 'user', dataB64: base64(text), chat });
    await settle();
    const { result, reason } = link.frames.at(-1)!;
    return reason ?? result;
  }
  return { ...link, write, state, type, again, typed: () => write.mock.calls.map(call => (call as unknown[])[1]) };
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

it('types a text once when its Return was refused, and does not join another text to it', async () => {
  const { state, type, typed } = await typing();
  expect(await type('hello')).toBe('applied');
  state.mockResolvedValueOnce({ refused: 'session-busy' });
  expect(await type('\r')).toBe('session-busy');
  expect(await type('other words')).toBe('text-left');
  expect(await type('hello')).toBe('applied');
  expect(await type('\r')).toBe('applied');
  expect(typed()).toEqual(['hello', '\r']);
  for (const text of ['hello', 'other words']) expect(await type(text)).toBe('text-left');
  state.mockResolvedValue({ last: 'after' });
  expect(await type('hello')).toBe('applied');
  expect(typed()).toEqual(['hello', '\r', 'hello']);
});

it('remembers the text when the link is cut before the Return, or before the host answers', async () => {
  const { write, state, type, typed, again } = await typing();
  expect(await type('hello')).toBe('applied');
  await again();
  expect(await type('other words')).toBe('text-left');
  expect(await type('hello')).toBe('applied');
  expect(await type('\r')).toBe('applied');
  expect(typed()).toEqual(['hello', '\r']);
  state.mockResolvedValue({ last: 'after' });
  write.mockRejectedValueOnce(new Error('no answer'));
  await type('next');
  await again();
  expect(await type('next')).toBe('applied');
  expect(typed()).toEqual(['hello', '\r', 'next']);
});

it.each(['a key', 'a new user message', 'a refusal by the host'])('forgets the text after %s', async event => {
  const { write, state, type, typed, again } = await typing();
  if (event === 'a refusal by the host') {
    write.mockRejectedValueOnce(Object.assign(new Error('stale'), { name: 'NativeTerminalRemoteError', code: 'stale-epoch' }));
  }
  await type('hello');
  if (event === 'a refusal by the host') await again();
  if (event === 'a key') expect(await type('\x7f')).toBe('applied');
  if (event === 'a new user message') state.mockResolvedValue({ last: 'after' });
  expect(await type('other words')).toBe('applied');
  expect(typed().at(-1)).toBe('other words');
});

it('takes a normal chain of messages, a late one, and the same words again once the first ones appeared', async () => {
  const { state, type, typed } = await typing();
  for (const [text, last] of [['one', 'm1'], ['two', 'm2'], ['two', 'm3']] as const) {
    expect(await type(text)).toBe('applied');
    expect(await type('\r')).toBe('applied');
    expect(await type('three')).toBe('text-left');
    state.mockResolvedValue({ last, turn: last });
  }
  expect(await type('three')).toBe('applied');
  expect(typed()).toEqual(['one', '\r', 'two', '\r', 'two', '\r', 'three']);
});

it('stops after an applied Return without effect: one more Return for the same text, then nothing', async () => {
  const { state, type, typed } = await typing('muse');
  for (const text of ['hello', '\r', 'hello', '\r']) expect(await type(text)).toBe('applied');
  for (const text of ['hello', 'other']) expect(await type(text)).toBe('text-left');
  expect(typed()).toEqual(['hello', '\r', '\r']);
  // A focus report comes from the terminal itself. The first Return belongs to the refused text.
  // The next one is a Return of the person: it is not checked, and proves nothing.
  const checks = state.mock.calls.length;
  expect(await type('\r')).toBe('text-left');
  for (const text of ['\x1b[I', '\x1b[<0;1;1M', '\r']) expect(await type(text)).toBe('applied');
  expect(state).toHaveBeenCalledTimes(checks);
  expect(await type('other')).toBe('text-left');
  expect(await type('\x7f')).toBe('applied');
  expect(await type('other')).toBe('applied');
});

it('follows the turn when the page no longer holds the user message', async () => {
  const { state, type } = await typing();
  state.mockResolvedValue({ last: '', turn: 't1' });
  for (const text of ['one', '\r']) expect(await type(text)).toBe('applied');
  expect(await type('two')).toBe('text-left');
  state.mockResolvedValue({ last: '' });
  expect(await type('two')).toBe('text-left');
  state.mockResolvedValue({ last: '', turn: 't2' });
  expect(await type('two')).toBe('applied');
});

it('refuses the Return when the text left the input line in the meantime', async () => {
  const { state, type, typed } = await typing();
  expect(await type('hello')).toBe('applied');
  state.mockResolvedValue({ last: 'after' });
  expect(await type('\r')).toBe('state-unknown');
  expect(await type('next')).toBe('applied');
  expect(typed()).toEqual(['hello', 'next']);
});

it('does not send the first part of a text whose second part was refused, when the Return is already there', async () => {
  const { send, frames, typed } = await typing();
  ['first part', ' second part', '\r'].forEach((text, index) => send({ ...identity, ch: 2, v: 1, s: 1, t: 'term.in',
    epoch: 1, inSeq: index + 1, ackThrough: 0, origin: 'user', dataB64: base64(text) }));
  await settle();
  expect(frames.slice(-3).map(({ result, reason }) => reason ?? result)).toEqual(['applied', 'text-left', 'text-left']);
  expect(typed()).toEqual(['first part']);
  // One Return only: the next one is what the person wants now.
  send({ ...identity, ch: 2, v: 1, s: 1, t: 'term.in', epoch: 1, inSeq: 4, ackThrough: 0, origin: 'user', dataB64: base64('\r') });
  await settle();
  expect(typed()).toEqual(['first part', '\r']);
});

it.each(['/clear', 'x'.repeat(4096), 'a refused state', 'a refused share'])('refuses once the Return behind a refused text (%#)', async text => {
  const { state, type, typed, withShareAllowed } = await typing('vibe');
  if (text === 'a refused state') state.mockResolvedValueOnce({ refused: 'session-busy' });
  if (text === 'a refused share') withShareAllowed.mockReturnValueOnce({ allowed: false, reason: 'excluded' });
  expect(await type(text)).not.toBe('applied');
  expect(await type('\r')).toBe('text-left');
  expect(typed()).toEqual([]);
  expect(await type('\r')).toBe('applied');
});

it('refuses the Return behind the end of a long text, and takes the Return of the next text', async () => {
  const { type, typed } = await typing('codex');
  for (const text of ['x'.repeat(4096), 'the end']) expect(await type(text)).toBe('text-not-plain');
  expect(await type('\r')).toBe('text-left');
  expect(await type('/clear')).toBe('text-not-plain');
  for (const text of ['hello', '\r']) expect(await type(text)).toBe('applied');
  expect(typed()).toEqual(['hello', '\r']);
});

it('lets the Return pass after a key that followed the refused text', async () => {
  const { type } = await typing('codex');
  expect(await type('/clear')).toBe('text-not-plain');
  for (const text of ['\x1b[B', '\r']) expect(await type(text)).toBe('applied');
});

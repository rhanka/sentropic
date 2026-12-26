import { expect, it, onTestFinished } from 'vitest';
import { createTerminalBridge } from '../../src/workstation/local/h2a/runtime/remote-agent/terminal-bridge.js';
import type { TrunkChannelContext } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { epoch, rollingLink } from './fixtures/rolling-link.js';

const terminal = (ch: number) => ({ ch, sid: 'session-' + ch, mode: 'observe', afterSeq: null, receivedSegBytes: 0 });
const credit = (ch: number) => ({ ch, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 1, sendLimitBytes: 100 });

it('addresses a control error on an observer-only channel from the local attachment', async () => {
  const target = { id: 'native', generation: 'g', incarnation: 'i' };
  const bridge = createTerminalBridge({
    catalogue: {
      resolveOpen: async sid => ({ ...target, sid, nativeId: target.id, socketPath: 'fake', ok: true }),
      onUnavailable: () => () => {},
      withShareAllowed(_sid, enqueue) { enqueue(); return { allowed: true }; },
    },
    connectNativeClient: async () => ({
      attachObserver: async () => ({ ...target, role: 'observer', controllerEpoch: 1 }),
      state: async () => ({ ...target, status: 'running', latestSeq: 0, cols: 80, rows: 24, holderKind: 'none',
        exit: null, stopSignal: null, controlled: false }),
      readOutput: async () => ({ ...target, latestSeq: 0, gap: null, chunks: [] }),
      close() {},
    }),
  });
  onTestFinished(() => bridge.dispose());
  const replies: Record<string, unknown>[] = [];
  const ctx: TrunkChannelContext = {
    ch: 2, linkGeneration: 1, close() {}, availableOutput: () => ({ records: 0, bytes: 0 }),
    authorized: async () => false, sendMeasured: () => 0,
    trySendOutput: () => 'no-credit', sendControl(record) { replies.push(record); return true; },
  };
  const { sid } = terminal(2);
  bridge.onOpen({ ...terminal(2), v: 1, t: 'term.open', mode: 'observe', s: 1 }, ctx);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(replies.at(-1)?.t).toBe('term.opened');
  bridge.onRecord?.(2, { v: 1, s: 2, ch: 2, t: 'term.ctl', action: 'acquire', sid, generation: 'other', incarnation: 'other' });
  expect(replies.at(-1)).toMatchObject({ t: 'err', code: 'control-unavailable', sid, generation: 'g', incarnation: 'i' });
});

it.each([false, true])('opens once and gates output with credit during replay = %s', async duringReplay => {
  let reads = 0;
  let states = 0;
  const target = { id: 's', generation: 'g', incarnation: 'i' };
  const bridge = createTerminalBridge({
    coalesceMs: 0,
    catalogue: {
      resolveOpen: async sid => ({ ...target, sid, nativeId: target.id, socketPath: 'fake', ok: true }),
      onUnavailable: () => () => {},
      withShareAllowed(_sid, enqueue) { enqueue(); return { allowed: true }; },
    },
    connectNativeClient: async () => ({
      attachObserver: async () => ({ ...target, role: 'observer', controllerEpoch: 1 }),
      state: async () => {
        if (++states === 2 && duringReplay) send('credit', credit(2));
        return { ...target, status: 'running', latestSeq: 1, cols: 80, rows: 24, holderKind: 'none',
          exit: null, stopSignal: null, controlled: false };
      },
      readOutput: async () => {
        reads++;
        return { ...target, latestSeq: 1, gap: null, chunks: [{ seq: 1, data: 'history' }] };
      },
      close() {},
    }),
  });
  onTestFinished(() => bridge.dispose());
  const { send, sent } = await rollingLink({ terminalConsumer: bridge });
  send('term.open', terminal(2));
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(reads).toBe(1);
  if (!duringReplay) {
    expect(sent).toEqual(['term.opened']);
    send('credit', credit(2));
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  expect(sent).toEqual(['term.opened', 'term.out']);
});

for (const delay of [0, 1, 150]) {
  it.each(['exit', 'refusal'])('keeps a second terminal live through 300 late frames after %s at ' + delay + 'ms', async kind => {
    let active!: TrunkChannelContext;
    const { send, advance, client, renew } = await rollingLink({ terminalConsumer: {
      onOpen(open, ctx) {
        if (open.ch === 2) { active = ctx; return; }
        if (kind === 'refusal') return { ok: false, code: 'excluded' };
        ctx.sendControl({ t: 'term.exit', sid: open.sid, incarnation: 'a' });
        ctx.close();
      },
    } });
    send('term.open', terminal(2));
    send('credit', credit(2));
    for (let i = 0; i < 300; i++) {
      const ch = 3 + i;
      if (delay && i % 12 === 0) {
        send('pong', { at: epoch + i * delay });
        renew(7800 + i * delay);
        await Promise.resolve();
      }
      send('term.open', terminal(ch));
      advance(delay);
      if (kind === 'exit') send('term.close', { ch, sid: terminal(ch).sid });
      else send('credit', credit(ch));
      expect(client.getState()).toBe('ready');
      expect(active.availableOutput().records).toBe(1);
    }
    if (delay === 0) send('credit', credit(3)); // evicted
    if (delay === 1) send('credit', credit(999)); // never allocated
    if (delay === 150) send('term.resize', { ch: 302, sid: terminal(302).sid, cols: 80, rows: 24 });
    expect(client.getState()).toBe('disconnected');
  });
}

import { onTestFinished, vi } from 'vitest';
import { createTerminalInput, type TerminalControlPort, type TerminalInputOptions } from '../../../src/workstation/local/h2a/runtime/remote-agent/terminal-input.js';
import type { TrunkChannelContext } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import type { TrunkTerminalRecord } from '../../../src/workstation/local/h2a/runtime/remote-agent/types.js';
import { createRemoteAgentSandbox } from './remote-agent-sandbox.js';

export const identity = { sid: 'sid', generation: 'gen-host-1', incarnation: 'host-1' };
export const settle = () => new Promise<void>(resolve => setImmediate(resolve));

export function controls(overrides: Partial<TerminalControlPort> = {},
  { shareRevision, ...options }: Pick<TerminalInputOptions, 'readDeadlineClock' | 'withLiveChatAllowed'> &
    { shareRevision?: string } = {}) {
  const box = createRemoteAgentSandbox();
  let epoch = 0;
  const port: TerminalControlPort = {
    async acquire(id, controllerId) {
      return { granted: true, lease: { ...identity, role: 'controller', id, controllerId, epoch: ++epoch } };
    },
    async release(lease) { return { ...identity, id: lease.id, controllerEpoch: lease.epoch + 1 }; },
    close: vi.fn(), state: vi.fn(), write: vi.fn(), resize: vi.fn(), stopIfIncarnation: vi.fn(),
    ...overrides,
  };
  const connect = vi.fn(async () => port);
  const withShareAllowed = vi.fn<TerminalInputOptions['withShareAllowed']>((_sid, enqueue) => {
    enqueue();
    return { allowed: true };
  });
  const runnerAuthority = vi.fn<NonNullable<TerminalInputOptions['runnerAuthority']>>(() => ({ allowed: true }));
  const input = createTerminalInput({
    ...options,
    root: box.root, env: box.env, scope: 'test', connectControlPort: connect,
    withShareAllowed, runnerAuthority,
  });
  onTestFinished(() => { input.dispose(); box.dispose(); });
  const frames: Record<string, unknown>[] = [];
  function attach(ch: number, address = identity, outputBoundary?: () => number | null) {
    const ctx: TrunkChannelContext = {
      ch, linkGeneration: 1, close: vi.fn(), availableOutput: vi.fn(), trySendOutput: vi.fn(),
      authorized: async () => false, sendMeasured: () => 0,
      sendControl(record) { frames.push({ ...record, ch }); return true; },
    };
    input.attachChannel({ ...address, shareRevision, ch, nativeId: address.sid, socketPath: 'test', ctx, outputBoundary });
  }
  const send = (record: TrunkTerminalRecord) => input.onRecord(record.ch, record);
  function acquire(ch = 2, address = identity) {
    send({ ...address, ch, v: 1, s: 1, t: 'term.ctl', action: 'acquire' });
  }
  function release(epoch: number, ch = 2) {
    send({ ...identity, ch, v: 1, s: 1, t: 'term.ctl', action: 'release', epoch });
  }
  function sync(epoch: number, ch = 2) {
    send({ ...identity, ch, v: 1, s: 1, t: 'term.in.sync', epoch, lastAckedInSeq: 0 });
  }
  attach(2);
  return { input, frames, port, connect, attach, acquire, release, sync, send, withShareAllowed, runnerAuthority };
}

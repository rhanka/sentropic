import { expect, onTestFinished, vi } from 'vitest';
import { nativeCatalogueSid } from '../../../src/workstation/link/index.js';
import { createLeaseDeadlineClock } from '../../../src/workstation/local/h2a/runtime/remote-agent/lease-deadline.js';
import type { NativeObserverSessionState } from '../../../src/workstation/local/h2a/runtime/remote-agent/terminal-bridge.js';
import { createRemoteUpNativeEffects, type RemoteUpCatalogue } from '../../../src/workstation/local/h2a/runtime/remote-agent/up-native-effects.js';
import type { RemoteAgentSandbox } from './remote-agent-sandbox.js';

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** Under fake time, one shared session that the site controls, and the loss of its link. */
export async function holdControl(
  box: Pick<RemoteAgentSandbox, 'root' | 'configDir' | 'env'>,
  watch: RemoteUpCatalogue & { stopWatch(): void },
  native: { id: string; generation: string; incarnation: string; socketPath: string; status: 'running' },
  shareRevision: string, leaseMs = 60_000,
) {
  const { id, generation, incarnation } = native;
  const state = { ...native, cols: 80, rows: 24, latestSeq: 0, controlled: true, controllerEpoch: 1,
    holderKind: 'remote' as const, exit: null, stopSignal: null };
  const port = { state: vi.fn(async (): Promise<NativeObserverSessionState> => state), write: vi.fn(),
    release: vi.fn(async () => ({ ...state, controllerEpoch: 2 })), close: vi.fn(), resize: vi.fn(), stopIfIncarnation: vi.fn(), readOutput: vi.fn(),
    attachObserver: async () => ({ ...state, role: 'observer' }),
    acquire: async (_: string, controllerId: string) => ({ granted: true as const,
      lease: { ...native, controllerId, role: 'controller' as const, epoch: 1 } }) };
  const now = Date.now();
  const deadlineClock = createLeaseDeadlineClock({ bootNow: Date.now, wallNow: Date.now, monoNow: Date.now,
    readyServerTimeMs: now, bootWhenAuthWasSentMs: now, monoWhenAuthWasSentMs: now });
  const effects = createRemoteUpNativeEffects({ ...box, scope: 'test', catalogue: watch,
    bridge: { connectNativeClient: async () => port }, input: { connectControlPort: async () => port, deadlineClock },
    readRunnerAuthority: () => () => ({ allowed: true }) });
  onTestFinished(() => effects.dispose());
  const { bridge, heldLeaseCount: held } = effects;
  const frame = { v: 1, s: 1, ch: 2, sid: nativeCatalogueSid(id), generation, incarnation, shareRevision } as const;
  const key = { ...frame, t: 'term.in', epoch: 1, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: 'YQ==' } as const;
  const sendControl = vi.fn(() => true);
  const availableOutput = vi.fn(() => ({ records: 0, bytes: 0 }));
  async function open() {
    bridge.onOpen({ ...frame, t: 'term.open', mode: 'observe', afterSeq: null, receivedSegBytes: 0 },
      { ch: 2, linkGeneration: 1, sendControl, availableOutput,
        authorized: async () => true, trySendOutput: vi.fn(), sendMeasured: vi.fn(), close: vi.fn() });
    await advance(0);
  }
  await open();
  bridge.onRecord!(2, { ...frame, t: 'term.ctl', action: 'acquire', leaseExpiresAtMs: now + leaseMs });
  await advance(0);
  expect(held()).toBe(1);
  function drop() {
    watch.stopWatch();
    bridge.onClose!(2, 'link');
    bridge.onLinkLost!({ linkGeneration: 1, at: Date.now(), reason: 'transport-error' });
  }
  return { port, held, bridge, frame, key, open, drop, sendControl, availableOutput };
}

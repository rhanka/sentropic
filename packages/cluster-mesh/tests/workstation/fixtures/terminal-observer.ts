import { expect, onTestFinished, vi } from 'vitest';
import { createTerminalBridge, type NativeObserverReplay, type NativeObserverSessionState, type TerminalBridgeOptions } from '../../../src/workstation/local/h2a/runtime/remote-agent/terminal-bridge.js';
import type { TrunkChannelContext } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import type { ScreenFrame } from '../../../src/workstation/terminal/screen-shadow.js';

export const tick = () => new Promise<void>(resolve => setImmediate(resolve));
export const open = (ch: number, afterSeq: number | null = null, receivedSegBytes = 0) =>
  ({ v: 1, s: 1, t: 'term.open', mode: 'observe', sid: 'session', ch, afterSeq, receivedSegBytes, shareRevision: 'rev' } as const);
export const segment = 16_384;
export const reset = '\x18\x1bc\x1b[?2026h';

export function observer(input?: TerminalBridgeOptions['input'], coalesceMs = 0,
  overrides: Pick<TerminalBridgeOptions, 'conversation'> & { catalogue?: Partial<TerminalBridgeOptions['catalogue']> } = {}) {
  const target = { id: 'demo', generation: 'g', incarnation: 'i' };
  const state = { ...target, status: 'running', latestSeq: 8, cols: 80, rows: 2, holderKind: 'none' as const,
    pid: 42, startedAt: 123, controlled: false, exit: null, stopSignal: null };
  const frame: ScreenFrame = { coverage: 'complete', seq: 8, cols: 80, rows: 2, normal: ['now\x1b[K', 'here\x1b[K'],
    cursor: { x: 4, y: 1 }, modes: '\x1b[?2004h', modesAfter: '\x1b[?25l', pen: '\x1b[31m', tail: '\x1b[' };
  const shot: typeof target & { frame: ScreenFrame; latestSeq: number; state: NativeObserverSessionState } =
    { ...target, frame, latestSeq: 8, state: { ...state } };
  const history = { ...target, seq: 8, from: 0, total: 1, lines: ['above'] };
  const chunks = Array.from({ length: 8 }, (_, i) => ({ seq: i + 1, data: 'old-' + (i + 1) }));
  const client = {
    attachObserver: async () => ({ ...target, role: 'observer', controllerEpoch: 0 }),
    state: async () => ({ ...state }),
    snapshot: vi.fn(async () => shot),
    readHistory: vi.fn(async () => history),
    readOutput: vi.fn(async (_id: string, after: number): Promise<NativeObserverReplay> => ({
      ...target, latestSeq: state.latestSeq, state: { ...state }, gap: null, chunks: chunks.filter(c => c.seq > after),
    })),
    close: vi.fn(),
  };
  let allowed = true;
  let shareRevision = 'rev';
  let gated = false;
  let unavailable!: Parameters<TerminalBridgeOptions['catalogue']['onUnavailable']>[0];
  const catalogue: TerminalBridgeOptions['catalogue'] = {
    resolveOpen: async sid => ({ ok: true, ...target, sid, nativeId: target.id, socketPath: 'fake' }),
    onUnavailable(listener) { unavailable = listener; return () => {}; },
    withShareAllowed(_sid, send, revision) {
      if (!allowed || revision?.shareRevision !== shareRevision) return { allowed: false, reason: 'excluded' };
      gated = true;
      try { send(); } finally { gated = false; }
      return { allowed: true };
    },
    ...overrides.catalogue,
  };
  const bridge = createTerminalBridge({ catalogue, input, conversation: overrides.conversation, connectNativeClient: async () => client, coalesceMs });
  onTestFinished(() => bridge.dispose());

  async function page(ch = 2, records = 8, after: number | null = null, received = 0) {
    const heard: Record<string, unknown>[] = [];
    const available = { records, bytes: records * segment };
    const ctx: TrunkChannelContext = {
      ch, linkGeneration: 1, close() {}, authorized: async () => false, sendMeasured: () => 0,
      availableOutput: () => available,
      sendControl(record) { heard.push(record); return true; },
      trySendOutput(record, bytes) {
        expect(gated).toBe(true);
        expect(bytes).toBeLessThanOrEqual(Math.min(available.bytes, segment));
        expect(Buffer.from(String(record.dataB64), 'base64')).toHaveLength(bytes);
        available.records--;
        available.bytes -= bytes;
        heard.push(record);
        return 'sent';
      },
    };
    const result = bridge.onOpen({ ...open(ch, after, received), shareRevision }, ctx);
    await tick();
    const out = () => heard.filter(r => r.t === 'term.out');
    return {
      heard, out, result, ctx, types: () => heard.map(r => r.t),
      text: () => Buffer.concat(out().map(r => Buffer.from(String(r.dataB64), 'base64'))).toString(),
      grant: async (count = 8) => {
        available.records = count;
        available.bytes = count * segment;
        bridge.onCredit?.(ch, available);
        await tick();
      },
    };
  }
  return { client, state, frame, shot, history, chunks, bridge, page, catalogue, unavailable,
    withdraw: () => { allowed = false; },
    reshare: () => { allowed = true; shareRevision = 'new-revision'; } };
}

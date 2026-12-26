// Pages of one signed-in owner that take control through a gated broker.
// Routine control is issued from the verified passkey site session: no
// challenge is minted and no step-up proof is consumed on acquire.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BrokerAudit } from '../../../src/audit/broker.ts';
import type { BrokerReceipt } from '../../../src/audit/broker.ts';
import { RemoteBroker } from '../../../src/broker/broker.ts';
import type { RemoteBrokerOptions } from '../../../src/broker/broker.ts';
import type {
  BrowserFrame, BrowserRecord, BrowserSession, ControlState, TrunkFrame, TrunkRecord,
} from '../../../src/broker/protocol.ts';
import type { CatalogueRow } from '../../../src/catalogue/read-model.ts';
import { InMemoryControlStateStore } from '../../../src/server/control-state-store.ts';
import { createStepUpGate } from '../../../src/server/step-up.ts';
import { attachment, b64, Clock, Socket, terminal } from './scenario.ts';

export const minute = 60_000;
const { sid } = terminal;
export const settle = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((done) => setImmediate(done)); };

/** Another terminal of the same workstation. */
export const second = { sid: 'sid-2', generation: 'gen-host-1', incarnation: 'host-2' };

export function controlledPages(
  options: { sessionMs?: number; v1ExpiresAtMs?: number } &
    Pick<RemoteBrokerOptions, 'verifyWorkspace' | 'personalWorkspace'> = {},
) {
  const clock = new Clock();
  clock.advance(Date.parse('2026-12-21T12:00:00.000Z'));
  const session: BrowserSession = {
    siteSessionId: 'site-1', expiresAt: clock.now() + (options.sessionMs ?? 8 * 60 * minute),
    meshId: attachment.meshId, tenantId: attachment.tenantId, userId: attachment.userId, loginJti: randomUUID(),
    passkeyVerified: true,
  };
  // What the site waits for while it judges a request: its own health, and
  // each audit event that must be written first.
  const held = new Map<string, Promise<void>>();
  const wait = async (point: string) => {
    const gate = held.get(point);
    held.delete(point);
    await gate;
  };
  /** The next wait at `point` lasts until `go`, or ends in a failure with `fail`. */
  function hold(point: string) {
    let go = () => {};
    let fail = () => {};
    held.set(point, new Promise<void>((resolve, reject) => { go = resolve; fail = () => reject(new Error(point)); }));
    return { go: async () => { go(); await settle(); }, fail: async () => { fail(); await settle(); } };
  }
  /** Changed by a test: the health of the site, and the right of the link to be operated. */
  const site = { healthy: true, mayOperate: true };
  // A read counter proves routine acquire consumes no step-up proof: the
  // broker must never consult this source for `term.ctl` acquire.
  const proofReads = { count: 0 };
  const stepUpGate = createStepUpGate({
    clock,
    proofSource: { readProof: async () => { proofReads.count++; await wait('proof'); return null; } },
    jtiStore: { consumeOnce: async () => true, isReady: () => true },
  });
  const receipts: BrokerReceipt[] = [];
  const audit = new BrokerAudit({ log: (receipt) => { receipts.push(receipt); }, metric() {}, audit: {
    isReady: () => true, append: async ({ event }) => { await wait(event); },
  } });
  const controlState = new InMemoryControlStateStore({ now: clock.now });
  const broker = new RemoteBroker(clock, audit, {
    stepUpGate, durableAudit: true, termInBatchMs: 0, controlState,
    canMutate: async () => { await wait('health'); return site.healthy; },
    ...(options.v1ExpiresAtMs === undefined ? {} : { v1ExpiresAtMs: options.v1ExpiresAtMs }),
    ...(options.verifyWorkspace ? { verifyWorkspace: options.verifyWorkspace } : {}),
    ...(options.personalWorkspace ? { personalWorkspace: options.personalWorkspace } : {}),
  });

  function row(shown: typeof terminal, change: Partial<CatalogueRow> = {}): CatalogueRow {
    return { ...shown, operable: true, workStatus: 'working', shareRevision: 'revision-1', ...change } as CatalogueRow;
  }

  /** A workstation that dials, and lists `rows` at once; `identity` changes its key or owner. */
  function workstation(rows: CatalogueRow[] | null = [row(terminal), row(second)], identity: Partial<typeof attachment> = {}) {
    const socket = new Socket<TrunkFrame>();
    const link = broker.connectTrunk({ ...attachment, ...identity }, socket, () => site.mayOperate)!;
    const receive = (record: TrunkRecord, bytes?: number) => link.receive(record, bytes);
    let changes = 0;
    /** A whole list: what it does not name is gone. */
    const stage = (shown: CatalogueRow[]) => {
      const snapId = `s${changes}`;
      if (shown.length) {
        changes++;
        receive({ v: 1, ch: 1, s: changes, catSeq: changes, t: 'cat.snapshot.part', nodeId: attachment.nodeId, snapId, part: 0, rows: shown }, 300);
      }
      return () => {
        changes++;
        receive({ v: 1, ch: 1, s: changes, catSeq: changes, t: 'cat.snapshot.end', nodeId: attachment.nodeId, snapId,
          partCount: shown.length ? 1 : 0, totalRows: shown.length, truncatedRows: 0 }, 180);
      };
    };
    const snapshot = (shown: CatalogueRow[]) => stage(shown)();
    if (rows) snapshot(rows); // null pauses admission before the first list.
    return {
      stage, snapshot,
      socket, receive, drop: () => link.disconnect(),
      /** The trunk has a ping of this workstation without its pong, or has its pong again. */
      quiet: (quiet: boolean) => link.quiet?.(quiet),
      /** The list of the workstation changes: a row says something else, or is gone. */
      changes({ upserts = [], removes = [] }: { upserts?: CatalogueRow[]; removes?: string[] }) {
        changes++;
        receive({ v: 1, ch: 1, s: changes, catSeq: changes, t: 'cat.delta', nodeId: attachment.nodeId, upserts, removes }, 200);
      },
      opened(ch: number, epoch?: number, shown = terminal) {
        receive({ t: 'term.opened', ch, ...shown, status: 'running', latestSeq: 0, gap: false, modePrefix: '',
          controllerEpoch: epoch ?? 0, holderKind: epoch === undefined ? 'none' : 'remote', size: { cols: 80, rows: 24 } });
      },
      /** A refusal or a loss as the workstation sends it: the channel and the session, not the instance. */
      states(ch: number, state: ControlState['state'], epoch?: number) {
        receive({ t: 'term.ctl.state', ch, sid, state, ...(epoch === undefined ? {} : { epoch }) } as TrunkRecord);
      },
    };
  }

  function page(previousId?: string, own = session) {
    const socket = new Socket<BrowserFrame>();
    const link = broker.connectBrowser(own, socket, previousId)!;
    const inputs = new Map<number, number>();
    const send = (record: BrowserRecord) => link.receive(record);
    const state = () => socket.last('term.ctl.state');
    return {
      id: link.connectionId, socket, send, state, drop: () => link.disconnect(),
      grant: () => socket.last('conn.state').controlGrant,
      open(node: ReturnType<typeof workstation>, shown = terminal, number = 2) {
        send({ t: 'term.open', ch: number, sid: shown.sid, nodeId: attachment.nodeId, mode: 'observe',
          afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
        const { ch } = node.socket.last('term.open');
        node.opened(ch, undefined, shown);
        return ch;
      },
      /** One click on « Take control »: no challenge, no ceremony. */
      async take() {
        send({ t: 'term.ctl', ch: 2, ...terminal, action: 'acquire' });
        await settle();
      },
      async type(epoch: number, origin: 'user' | 'terminal-reply' = 'user', text = 'a') {
        const inSeq = (inputs.get(epoch) ?? 0) + 1;
        inputs.set(epoch, inSeq);
        send({ t: 'term.in', ch: 2, ...terminal, epoch, inSeq, ackThrough: 0, origin, dataB64: b64(text) });
        await settle();
      },
    };
  }

  /** Answers the acquire the broker last forwarded. */
  function granted(node: ReturnType<typeof workstation>, epoch: number) {
    const frame = node.socket.last('term.ctl');
    assert.equal(frame.action, 'acquire', 'the broker forwarded an acquire');
    node.receive({ t: 'term.ctl.state', ch: frame.ch, ...terminal, state: 'granted', epoch });
    return (frame as { leaseExpiresAtMs?: number }).leaseExpiresAtMs!;
  }

  /** A page in control at epoch 1, acquired silently from the sign-in. */
  async function inControl() {
    // The catalogue travels only while a page watches.
    const owner = page();
    const node = workstation();
    const ch = owner.open(node);
    await owner.take();
    const deadline = granted(node, 1);
    assert.equal(owner.state().state, 'granted');
    return { node, owner, ch, deadline };
  }

  const typed = (node: ReturnType<typeof workstation>) => node.socket.all('term.in').length;
  const releases = (node: ReturnType<typeof workstation>) =>
    node.socket.all('term.ctl').filter(({ action }) => action === 'release').length;
  return { broker, clock, session, site, controlState, proofReads, receipts, hold, row, workstation, page, granted, inControl, typed, releases };
}

// Pages of one signed-in owner that take control through a real step-up gate.
// The proof lives 300 s, as the auth library mints it, on the injected clock.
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
import { buildOperateAcquireTargetId, passkeyFreshAcr } from '../../../src/ports/remote.ts';
import { InMemoryControlStateStore } from '../../../src/server/control-state-store.ts';
import { createStepUpGate } from '../../../src/server/step-up.ts';
import type { StepUpProof } from '../../../src/server/step-up.ts';
import { attachment, b64, Clock, Socket, terminal } from './scenario.ts';

export const minute = 60_000;
export const proofMs = 5 * minute;
const { sid } = terminal;
export const settle = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((done) => setImmediate(done)); };

/** Another terminal of the same workstation. */
export const second = { sid: 'sid-2', generation: 'gen-host-1', incarnation: 'host-2' };

export function controlledPages(
  options: { sessionMs?: number } & Pick<RemoteBrokerOptions, 'verifyWorkspace' | 'personalWorkspace'> = {},
) {
  const clock = new Clock();
  clock.advance(Date.parse('2026-12-21T12:00:00.000Z'));
  const session: BrowserSession = {
    siteSessionId: 'site-1', expiresAt: clock.now() + (options.sessionMs ?? 8 * 60 * minute),
    meshId: attachment.meshId, tenantId: attachment.tenantId, userId: attachment.userId, loginJti: randomUUID(),
  };
  // What the site waits for while it judges a request: its own health, each audit
  // event that must be written first, and the passkey proof.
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
  const proofs = new Map<string, StepUpProof>();
  const spent = new Set<string>();
  const stepUpGate = createStepUpGate({
    clock,
    proofSource: { readProof: async ({ targetId }) => { await wait('proof'); return proofs.get(targetId) ?? null; } },
    jtiStore: { consumeOnce: async (jti) => !spent.has(jti) && Boolean(spent.add(jti)), isReady: () => true },
  });
  const receipts: BrokerReceipt[] = [];
  const audit = new BrokerAudit({ log: (receipt) => { receipts.push(receipt); }, metric() {}, audit: {
    isReady: () => true, append: async ({ event }) => { await wait(event); },
  } });
  const broker = new RemoteBroker(clock, audit, {
    stepUpGate, durableAudit: true, termInBatchMs: 0, controlState: new InMemoryControlStateStore({ now: clock.now }),
    canMutate: async () => { await wait('health'); return site.healthy; },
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
      /** One click on « Take control ». */
      async take(acquireChallengeId?: string) {
        send({ t: 'term.ctl', ch: 2, ...terminal, action: 'acquire', ...(acquireChallengeId ? { acquireChallengeId } : {}) });
        await settle();
      },
      /** The passkey ceremony of the challenge the page was last given. */
      confirm(change: Partial<StepUpProof> = {}) {
        const challenge = (state() as { acquireChallengeId?: string }).acquireChallengeId;
        assert.ok(challenge, 'the broker asked for a passkey');
        const targetId = buildOperateAcquireTargetId(attachment.meshId, link.connectionId, challenge);
        const proof: StepUpProof = {
          jti: randomUUID(), siteSessionId: own.siteSessionId, userId: own.userId, purpose: 'operate-acquire',
          targetId, expiresAtMs: clock.now() + proofMs, acr: passkeyFreshAcr, amr: ['hwk', 'user', 'mfa'],
          authTime: Math.floor(clock.now() / 1000), issuedAtMs: clock.now(),
          meshId: attachment.meshId, tenantId: attachment.tenantId, ...change,
        };
        proofs.set(targetId, proof);
        return { challenge, proof };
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

  /** A page in control at epoch 1 after one passkey ceremony. */
  async function inControl() {
    // The catalogue travels only while a page watches.
    const owner = page();
    const node = workstation();
    const ch = owner.open(node);
    await owner.take();
    const { challenge, proof } = owner.confirm();
    await owner.take(challenge);
    const deadline = granted(node, 1);
    assert.equal(owner.state().state, 'granted');
    return { node, owner, ch, challenge, proof, deadline };
  }

  const typed = (node: ReturnType<typeof workstation>) => node.socket.all('term.in').length;
  const releases = (node: ReturnType<typeof workstation>) =>
    node.socket.all('term.ctl').filter(({ action }) => action === 'release').length;
  return { broker, clock, session, site, spent, receipts, hold, row, workstation, page, granted, inControl, typed, releases };
}

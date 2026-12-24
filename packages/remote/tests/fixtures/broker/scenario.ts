import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { BrokerAudit } from '../../../src/audit/broker.ts';
import type { BrokerReceipt } from '../../../src/audit/broker.ts';
import type {
  BrowserFrame, BrowserRecord, BrokerClock, BrokerSocket, TrunkFrame, TrunkRecord,
} from '../../../src/broker/protocol.ts';
import { createRemoteServer } from '../../../src/server/remote.ts';
import type { BrowserUpgrade, TrunkServer } from '../../../src/server/remote.ts';

export const origin = 'https://remote.example.test';
export const attachment = {
  meshId: 'remote', tenantId: 'owner', userId: 'user', nodeId: 'node', enrolmentRef: 'enrolled',
};
export const terminal = { sid: 'sid', generation: 'gen-host-1', incarnation: 'host-1' };
export const typed = 'typed-private-marker';
export const output = 'terminal-private-marker';
export const address = '198.51.100.44';
export const forwarded = '203.0.113.7';
export const b64 = (value: string) => Buffer.from(value).toString('base64');

export class Clock implements BrokerClock {
  #time = 0;
  #timers = new Map<object, { at: number; run: () => void }>();

  now = () => this.#time;

  schedule(delay: number, run: () => void) {
    const key = {};
    this.#timers.set(key, { at: this.#time + delay, run });
    return () => { this.#timers.delete(key); };
  }

  advance(ms: number) {
    const end = this.#time + ms;
    while (true) {
      const next = [...this.#timers].sort(([, a], [, b]) => a.at - b.at)[0];
      if (!next || next[1].at > end) break;
      this.#time = next[1].at;
      this.#timers.delete(next[0]);
      next[1].run();
    }
    this.#time = end;
  }
}

export class Socket<T extends { t: string }> implements BrokerSocket<T> {
  readonly frames: T[] = [];
  closed?: string;
  blockFlush = false;
  rejectOutput = false;

  write = (record: T) => {
    assert.equal(this.closed, undefined);
    if (this.rejectOutput && record.t === 'term.out') return false;
    this.frames.push(record);
    return true;
  };

  flush = () => this.blockFlush ? new Promise<void>(() => {}) : Promise.resolve();
  close = (reason: string) => { this.closed = reason; };

  all<K extends T['t']>(type: K) {
    return this.frames.filter((frame): frame is Extract<T, { t: K }> => frame.t === type);
  }

  last<K extends T['t']>(type: K) {
    const frame = this.all(type).at(-1);
    assert.ok(frame, `expected ${type}`);
    return frame;
  }
}

export function scenario(t: TestContext, clock = new Clock(), extra: Partial<Parameters<typeof createRemoteServer>[0]> = {}) {
  const logs: BrokerReceipt[] = [];
  const metrics: BrokerReceipt[] = [];
  const audit: BrokerReceipt[] = [];
  const observers = new BrokerAudit({
    log: (receipt) => logs.push(receipt),
    metric: (receipt) => metrics.push(receipt),
    audit: { isReady: () => true, append: async (receipt) => { audit.push(receipt); } },
  });
  let upgrade: BrowserUpgrade | undefined;
  let trunk: TrunkServer | undefined;
  let loginChecks = 0;
  const mounted: string[] = [];
  const service = createRemoteServer({
    root: {},
    origin,
    cookieName: '__Host-remote',
    clock,
    audit: observers,
    siteLogin: {
      mount: (_root, routes) => { mounted.push(routes.path); },
      async authorizeWebSocket(request) {
        loginChecks++;
        return request.headers.get('cookie')?.includes('__Host-remote=valid') ? {
          siteSessionId: 'session', expiresAt: 8 * 60 * 60_000,
          meshId: attachment.meshId, tenantId: attachment.tenantId, userId: attachment.userId,
        } : null;
      },
    },
    browser: { install: (path, handler) => { mounted.push(path); upgrade = handler; } },
    trunk: { install: (handler, path) => { mounted.push(path); trunk = handler; } },
    ...extra,
  });
  t.after(async () => {
    const drained = service.drain();
    clock.advance(5_000);
    await drained;
  });

  function dialTrunk(options: { stepUp?: boolean; scope?: typeof attachment } = {}) {
    const socket = new Socket<TrunkFrame>();
    const link = trunk!.onAdmitted(options.scope ?? attachment, socket, () => options.stepUp !== true);
    return { socket, link };
  }

  function node(options?: Parameters<typeof dialTrunk>[0]) {
    const { socket, link } = dialTrunk(options);
    assert.ok(link);
    return {
      socket,
      receive(record: TrunkRecord, encodedCatalogueBytes?: number) { link.receive(record, encodedCatalogueBytes); },
      catalogue() {
        link.receive({
          v: 1, ch: 1, s: 1, catSeq: 1, t: 'cat.snapshot.part', nodeId: attachment.nodeId,
          snapId: 'snapshot', part: 0, rows: [{
            sid: terminal.sid, operable: true, workStatus: 'working',
            // §4.3.4: rows carry the instance identity the opt-in is bound to.
            generation: terminal.generation, incarnation: terminal.incarnation,
          }],
        }, 300);
        link.receive({
          v: 1, ch: 1, s: 2, catSeq: 2, t: 'cat.snapshot.end', nodeId: attachment.nodeId,
          snapId: 'snapshot', partCount: 1, totalRows: 1, truncatedRows: 0,
        }, 180);
      },
      opened(ch = socket.last('term.open').ch, epoch: number | null = null) {
        link.receive({
          t: 'term.opened', ch, ...terminal, status: 'running', latestSeq: 0, gap: false,
          modePrefix: '', controllerEpoch: epoch ?? 0, holderKind: epoch === null ? 'none' : 'remote',
          size: { cols: 80, rows: 24 },
        });
      },
      drop: () => link.disconnect(),
    };
  }

  async function dial(options: { origin?: string; cookie?: string; connectionId?: string } = {}) {
    const socket = new Socket<BrowserFrame>();
    const accepted = await upgrade!(new Request(origin + '/ws/v1', { headers: {
      Origin: options.origin ?? origin, Cookie: options.cookie ?? '__Host-remote=valid',
      'X-Forwarded-For': forwarded, 'X-Real-IP': address, 'X-ASN': 'AS64500', 'X-Country': 'ZZ',
    } }), socket, options.connectionId);
    return { socket, accepted };
  }

  async function browser(connectionId?: string) {
    const { socket, accepted } = await dial({ connectionId });
    assert.ok(accepted);
    const send = (record: BrowserRecord) => accepted.receive(record);
    return {
      id: accepted.connectionId,
      socket,
      send,
      credit(ch = 2, throughSeq = 0, throughBytes = 0) {
        send({
          t: 'credit', ch, receivedThroughSeq: throughSeq, receivedThroughBytes: throughBytes,
          sendLimitSeq: throughSeq + 8, sendLimitBytes: throughBytes + 131_072,
        });
      },
      open(ch = 2, target = terminal) {
        send({
          t: 'term.open', ch, nodeId: attachment.nodeId, sid: target.sid, mode: 'observe',
          afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
        });
      },
      resume(epoch: number | null, lastAckedInSeq = 0, afterSeq: number | null = null, receivedSegBytes = 0, identity = terminal) {
        send({ t: 'resume', ch: 2, nodeId: attachment.nodeId, ...identity, epoch, lastAckedInSeq, afterSeq, receivedSegBytes });
      },
      acquire(ch = 2) { send({ t: 'term.ctl', ch, ...terminal, action: 'acquire' }); },
      type(epoch: number, inSeq: number, ackThrough = 0, text = typed) {
        send({ t: 'term.in', ch: 2, ...terminal, epoch, inSeq, ackThrough, origin: 'user', dataB64: b64(text) });
      },
      drop: () => accepted.disconnect(),
    };
  }

  return { service, observers, clock, logs, metrics, audit, node, browser, dial, dialTrunk, mounted, loginChecks: () => loginChecks };
}

export type Scenario = ReturnType<typeof scenario>;
export async function controlled(s: Scenario) {
  const node = s.node();
  const browser = await s.browser();
  node.catalogue();
  browser.open();
  const ch = node.socket.last('term.open').ch;
  node.opened(ch);
  browser.acquire();
  node.receive({ t: 'term.ctl.state', ch, ...terminal, state: 'granted', epoch: 7 });
  assert.equal(browser.socket.last('term.ctl.state').state, 'granted');
  return { node, browser, ch };
}

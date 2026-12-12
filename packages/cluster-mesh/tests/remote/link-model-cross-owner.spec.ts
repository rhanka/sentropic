// RM-C Lot F (REVIEW-f) — both hops through their receiving owners. Records
// emitted by one hop are dispatched into the other hop's dispatcher (never
// judged by a predicate alone), each sequence space advances independently,
// and the terminal-family boundary is pinned by the receiver's verdict.
import { describe, expect, it } from 'vitest';
import { createTrunkCreditLane } from '../../src/trunk/credit.js';
import {
  TRUNK_TEST_ATTACHMENT, createTrunkTestLink, outboundCapFor, terminalCapFor,
} from './link-testkit.js';
import {
  assertTraceInvariants, appHandshakeSteps, createTraceModel, expectTraceInbound,
  expectTraceOutbound, installTraceCredit, nodeHandshakeSteps, queueTraceEmission,
  runTraceSteps, termInSyncRecord, termOpenRecord, termOpenedRecord,
  type TraceAllocation, type TraceCredit, type TraceModel, type TraceSteps,
} from './link-trace-model.js';

const NODE = 'node-1';

const hop = (role: 'node' | 'app', clock: { t: number }, authority?: { revision: number }) => {
  const link = createTrunkTestLink({
    attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: ['node-1', 'node-2'], role,
    now: () => clock.t, deadlineMs: 15_000,
    ...(authority === undefined ? {} : { currentAuthorityRevision: () => authority.revision }),
  });
  return createTraceModel(link, role);
};

const runSteps = (model: TraceModel, clock: { t: number }, steps: TraceSteps): void => {
  runTraceSteps(model, steps, (fn) => {
    model.clock = clock.t;
    fn();
    assertTraceInvariants(model);
    clock.t += 20;
  });
};

describe('RM-C Lot F both hops through the receiving owner (§7.1, §7.5)', () => {
  it('exchanges traffic in both directions with independent sequence spaces', () => {
    const nodeClock = { t: 8_000_000 };
    const appClock = { t: 9_000_000 };
    const authority = { revision: 0 };
    const node = hop('node', nodeClock);
    const app = hop('app', appClock, authority);
    runSteps(node, nodeClock, nodeHandshakeSteps(node));
    runSteps(app, appClock, appHandshakeSteps(app, authority));

    const both = (): void => {
      assertTraceInvariants(node);
      assertTraceInvariants(app);
    };
    const appStep = (fn: () => void): void => {
      app.clock = appClock.t;
      fn();
      both();
      appClock.t += 20;
    };
    const nodeStep = (fn: () => void): void => {
      node.clock = nodeClock.t;
      fn();
      both();
      nodeClock.t += 20;
    };

    // App -> node maintenance crosses into the node dispatcher.
    let appPing: Record<string, unknown> = {};
    appStep(() => {
      appPing = expectTraceOutbound(app, outboundCapFor(app.link), { v: 1, t: 'ping', ch: 0 }).record;
    });
    nodeStep(() => {
      expectTraceInbound(node, appPing, { ok: true, observed: true });
    });
    expect(node.link.snapshot().sequences).toEqual({
      'node-to-app': node.emitted, 'app-to-node': node.inboundObserved,
    });
    expect(app.link.snapshot().sequences).toEqual({
      'node-to-app': app.inboundObserved, 'app-to-node': app.emitted,
    });

    // Node -> app maintenance crosses back, spaces still independent.
    let nodePing: Record<string, unknown> = {};
    nodeStep(() => {
      nodePing = expectTraceOutbound(node, outboundCapFor(node.link), { v: 1, t: 'ping', ch: 0 }).record;
    });
    appStep(() => {
      expectTraceInbound(app, nodePing, { ok: true, observed: true });
    });

    // A resume translation dispatched through the receiving node owner: the
    // terminal family is not wired into the link dispatcher, so the node
    // observes each record once and refuses it without terminating (§3.1).
    let translated: readonly Record<string, unknown>[] = [];
    appStep(() => {
      const input = {
        sid: 'sess-2', nodeId: NODE, ch: 2, mode: 'observe' as const, afterSeq: 0,
        receivedSegBytes: 0, cols: 80, rows: 24, epoch: 1, lastAckedInSeq: 0,
        generation: 1, incarnation: 1,
      };
      const result = app.link.translateResume(terminalCapFor(app.link), input);
      if (!result.ok) throw new Error(`expected translation: ${result.code}`);
      translated = result.records;
      const expected = [
        termOpenRecord(2, app.emitted, input.sid, input),
        termInSyncRecord(2, app.emitted + 1, input),
      ];
      expect(translated).toEqual(expected);
      for (const record of expected) queueTraceEmission(app, record);
      app.allocations.set(2, {
        ch: 2, sid: 'sess-2', nodeId: NODE, state: 'PENDING', handle: result.handle,
      });
    });
    for (const record of translated) {
      nodeStep(() => {
        expectTraceInbound(node, record, {
          ok: false, code: 'record-not-admitted', observed: true, terminated: false,
        });
      });
    }

    // Node terminal output through the credit lane, dispatched into the app:
    // same boundary in the other direction, observed exactly once.
    nodeStep(() => {
      const bound = node.link.bindTerminal(terminalCapFor(node.link), {
        attachment: TRUNK_TEST_ATTACHMENT, sid: 'sess-3', nodeId: NODE, ch: 3,
      });
      if (!bound.ok) throw new Error(`expected allocation: ${bound.code}`);
      node.allocations.set(3, { ch: 3, sid: 'sess-3', nodeId: NODE, state: 'PENDING', handle: bound.handle });
      installTraceCredit(node, 3);
    });
    let openedRecord: Record<string, unknown> = {};
    nodeStep(() => {
      const payload = {
        generation: 1, incarnation: 1, status: 'open', latestSeq: 0, gap: false,
        modePrefix: '', controllerEpoch: 0, holderKind: 'none' as const, size: { cols: 80, rows: 24 },
      };
      const opened = node.link.openTerminal(terminalCapFor(node.link),
        (node.allocations.get(3) as TraceAllocation).handle, payload);
      if (!opened.ok) throw new Error(`expected term.opened: ${opened.code}`);
      openedRecord = opened.record;
      const expected = termOpenedRecord(3, node.emitted, 'sess-3', payload);
      expect(opened.record).toEqual(expected);
      queueTraceEmission(node, expected);
      (node.allocations.get(3) as { state: string }).state = 'OPEN';
    });
    // The opened record crosses first: the app's inbound space is
    // consecutive across every record type, terminal family included.
    appStep(() => {
      expectTraceInbound(app, openedRecord, {
        ok: false, code: 'record-not-admitted', observed: true, terminated: false,
      });
    });
    let termOutRecord: Record<string, unknown> = {};
    nodeStep(() => {
      const credit = node.credit.get(3) as TraceCredit;
      const lane = createTrunkCreditLane({
        hopId: 'trunk:er-1', direction: 'node-to-app', ch: 3, attachmentKey: 'trunk:er-1', link: node.link,
      });
      const expected = {
        v: 1, t: 'term.out', ch: 3, s: node.emitted, sid: 'sess-3', incarnation: 1,
        firstSeq: credit.nextOrdinal, lastSeq: credit.nextOrdinal, seg: 0, segLast: true, dataB64: 'QQ==',
      };
      lane.push(NODE, { ...expected, s: 0 });
      const pulled = lane.pull();
      if (pulled === null) throw new Error('expected term.out admission');
      termOutRecord = pulled.record;
      expect(pulled.record).toEqual(expected);
      credit.nextOrdinal += 1;
      credit.cumulativeRecords += 1;
      credit.cumulativeBytes += 1;
      queueTraceEmission(node, expected);
    });
    appStep(() => {
      expectTraceInbound(app, termOutRecord, {
        ok: false, code: 'record-not-admitted', observed: true, terminated: false,
      });
    });

    // The two hops never shared a counter through any of this traffic.
    expect(app.link.snapshot().sequences['app-to-node']).toBe(app.emitted);
    expect(node.link.snapshot().sequences['app-to-node']).toBe(node.inboundObserved);
    expect(node.link.snapshot().sequences['node-to-app']).toBe(node.emitted);
    expect(app.link.snapshot().sequences['node-to-app']).toBe(app.inboundObserved);
    expect(app.emitted).toBeGreaterThan(0);
    expect(node.emitted).toBeGreaterThan(0);
  });
});

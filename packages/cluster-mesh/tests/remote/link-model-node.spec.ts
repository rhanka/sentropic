// RM-C Lot F (REVIEW-f) — node-hop model-based trace. The reference model
// (link-trace-model.ts) owns every expectation; this spec only defines the
// event alphabet and the seeded interleavings. Authentication, activation,
// refresh, snapshots, termination and reconnect are events in the alphabet,
// each record asserted individually, and mandatory coverage is checked.
import { describe, expect, it } from 'vitest';
import type { TrunkCatalogueSourceRow } from '../../src/trunk/catalogue.js';
import { createTrunkCreditLane, type TrunkCreditLane } from '../../src/trunk/credit.js';
import {
  TRUNK_TEST_ATTACHMENT, createTrunkTestLink, outboundCapFor, terminalCapFor,
} from './link-testkit.js';
import {
  TRACE_CHANNELS, applyTraceGrant, assertTraceInvariants, createTraceModel, expectDeepFrozen,
  expectTraceInbound, expectTraceOutboundRefusal, installTraceCredit, jcsBytesOf, mulberry32,
  nodeHandshakeSteps, nodeRefreshSteps, queueTraceEmission, reconnectTraceGeneration,
  runTraceInterleaved, settleTraceHead, terminateTraceEvent, terminateTraceModel, traceGrant,
  type TraceAllocation, type TraceCredit, type TraceInterlude, type TraceModel, type TraceSteps,
} from './link-trace-model.js';

const NODE = 'node-1';
const NONCE_B = 'BBBBBBBBBBBBBBBBBBBBBB';
const terminalPayload = {
  generation: 1, incarnation: 1, status: 'open', latestSeq: 0, gap: false,
  modePrefix: '', controllerEpoch: 0, holderKind: 'none' as const, size: { cols: 80, rows: 24 },
};
const pubRow = (sid: string): TrunkCatalogueSourceRow => ({
  sid, name: `name-${sid}`, workspaceLabel: `ws-${sid}`, cliHost: 'cli-1',
  workStatus: '_working', terminalHost: NODE, startedAt: '2026-12-11T00:00:00.000Z',
});

describe('RM-C Lot F node-hop trace (independent model, §6)', () => {
  it('holds I1-I18 with lifecycle inside the alphabet and mandatory coverage', () => {
    const clock = { t: 1_000_000 };
    const link = createTrunkTestLink({
      attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: ['node-1', 'node-2'],
      role: 'node', now: () => clock.t, deadlineMs: 15_000,
    });
    const model: TraceModel = createTraceModel(link, 'node');
    const random = mulberry32(0x5eed_0001);
    const lanes = new Map<number, TrunkCreditLane>();
    const laneFor = (ch: number): TrunkCreditLane => {
      let lane = lanes.get(ch);
      if (lane === undefined) {
        lane = createTrunkCreditLane({
          hopId: 'trunk:er-1', direction: 'node-to-app', ch, attachmentKey: 'trunk:er-1', link,
        });
        lanes.set(ch, lane);
      }
      return lane;
    };
    let lastSettled: Record<string, unknown> | null = null;
    let pubCount = 0;
    let ackCount = 0;
    let pendingPub: { records: Record<string, unknown>[]; index: number } | null = null;

    const step = (fn: () => void): void => {
      model.clock = clock.t;
      fn();
      assertTraceInvariants(model);
      clock.t += 20;
    };
    // §6/N2-5/N3-3: synchronization records are not an uninterrupted scripted
    // block. Every image record is its own step — asserted to cross exactly one
    // record — and one outbound-space event is drawn between them, so a delta,
    // a terminal send or a settlement really lands while the image is
    // incomplete, on the other sequence space, so the image's own `s` chain
    // stays consecutive.
    const runInterleaved = (steps: TraceSteps): void => {
      runTraceInterleaved(model, random, steps, step, outboundInterludes);
    };

    const delta = (): void => {
      topUp(1);
      const credit = model.credit.get(1) as TraceCredit;
      const expected = {
        v: 1, t: 'cat.delta', ch: 1, s: model.emitted, catSeq: credit.nextOrdinal,
        nodeId: NODE, upserts: [], removes: [`a-${model.emitted}`],
      };
      const lane = laneFor(1);
      lane.push(NODE, { ...expected, s: 0, catSeq: 0 });
      const pulled = lane.pull();
      if (pulled === null) throw new Error('expected catalogue delta admission');
      expect(pulled.record).toEqual(expected);
      credit.cumulativeBytes += jcsBytesOf(expected);
      credit.nextOrdinal += 1;
      credit.cumulativeRecords += 1;
      queueTraceEmission(model, expected);
      model.coverage.add('cat-delta');
    };

    const allocate = (): void => {
      const ch = TRACE_CHANNELS.find((candidate) => !model.allocations.has(candidate)) as number;
      const sid = `sess-${ch}`;
      const bound = link.bindTerminal(terminalCapFor(link), {
        attachment: TRUNK_TEST_ATTACHMENT, sid, nodeId: NODE, ch,
      });
      if (!bound.ok) throw new Error(`expected allocation: ${bound.code}`);
      model.allocations.set(ch, { ch, sid, nodeId: NODE, state: 'PENDING', handle: bound.handle });
      installTraceCredit(model, ch);
      model.coverage.add('allocate');
    };

    const open = (): void => {
      const allocation = [...model.allocations.values()].find((a) => a.state === 'PENDING');
      if (allocation === undefined) throw new Error('no pending allocation');
      const opened = link.openTerminal(terminalCapFor(link), allocation.handle, terminalPayload);
      if (!opened.ok) throw new Error(`expected term.opened: ${opened.code}`);
      const expected = {
        v: 1, t: 'term.opened', ch: allocation.ch, s: model.emitted,
        sid: allocation.sid, ...terminalPayload,
      };
      expect(opened.record).toEqual(expected);
      queueTraceEmission(model, expected);
      allocation.state = 'OPEN';
      model.coverage.add('term-opened');
    };

    const emitOut = (): void => {
      const allocation = [...model.allocations.values()].find((a) => a.state === 'OPEN');
      if (allocation === undefined) throw new Error('no open allocation');
      topUp(allocation.ch);
      const credit = model.credit.get(allocation.ch) as TraceCredit;
      const expected = {
        v: 1, t: 'term.out', ch: allocation.ch, s: model.emitted, sid: allocation.sid,
        incarnation: 1, firstSeq: credit.nextOrdinal, lastSeq: credit.nextOrdinal,
        seg: 0, segLast: true, dataB64: 'QQ==',
      };
      const lane = laneFor(allocation.ch);
      lane.push(NODE, { ...expected, s: 0 });
      const pulled = lane.pull();
      if (pulled === null) throw new Error('expected term.out admission');
      expect(pulled.record).toEqual(expected);
      expect(pulled.catSeq).toBe(credit.nextOrdinal);
      credit.nextOrdinal += 1;
      credit.cumulativeRecords += 1;
      credit.cumulativeBytes += 1;
      queueTraceEmission(model, expected);
      model.coverage.add('term-out');
    };

    const grantOn = (ch: number): void => {
      const capability = link.issueCapability({ purpose: 'credit-lane', direction: 'node-to-app', channel: ch });
      expect(link.applyCredit(capability, traceGrant(model, ch))).toBe('allow');
      applyTraceGrant(model, ch);
      model.coverage.add(ch === 1 ? 'grant-catalogue' : 'grant-terminal');
    };

    // §7.4: at its ceiling the lane pauses without consuming or refusing the
    // head, so the trace grants the window it needs before it queues a record —
    // a paused send is a real protocol state, never a drawn outcome.
    const topUp = (ch: number): void => {
      const credit = model.credit.get(ch) as TraceCredit;
      if (credit.cumulativeRecords + 1 > credit.sendLimitSeq
        || credit.sendLimitBytes - credit.cumulativeBytes < 4096) {
        grantOn(ch);
      }
    };

    const close = (): void => {
      const allocation = [...model.allocations.values()][0] as TraceAllocation;
      expect(link.closeTerminal(terminalCapFor(link), allocation.handle))
        .toMatchObject({ ok: true, ch: allocation.ch });
      model.allocations.delete(allocation.ch);
      model.retiredAllocations.push(allocation);
      model.credit.delete(allocation.ch);
      lanes.delete(allocation.ch);
      model.coverage.add('close');
    };

    const snapshotStart = (): void => {
      if (pendingPub !== null) throw new Error('a snapshot publish is already in flight');
      topUp(1);
      const credit = model.credit.get(1) as TraceCredit;
      pubCount += 1;
      const snapId = `snap-pub-${pubCount}`;
      const rows = [pubRow('s-00'), pubRow('s-01'), pubRow('s-02')];
      const part = {
        v: 1, t: 'cat.snapshot.part', ch: 1, s: model.emitted, catSeq: credit.nextOrdinal,
        nodeId: NODE, snapId, part: 0, rows,
      };
      const end = {
        v: 1, t: 'cat.snapshot.end', ch: 1, s: model.emitted + 1, catSeq: credit.nextOrdinal + 1,
        nodeId: NODE, snapId, partCount: 1, totalRows: 3, truncatedRows: 0,
      };
      const lane = laneFor(1);
      lane.push(NODE, { ...part, s: 0, catSeq: 0 });
      lane.push(NODE, { ...end, s: 0, catSeq: 0 });
      pendingPub = { records: [part, end], index: 0 };
      model.coverage.add('snapshot-begin');
    };

    const snapshotPull = (): void => {
      if (pendingPub === null) throw new Error('no pending snapshot');
      topUp(1);
      const expected = pendingPub.records[pendingPub.index] as Record<string, unknown>;
      const pulled = laneFor(1).pull();
      if (pulled === null) throw new Error('expected snapshot record admission');
      expect(pulled.record).toEqual(expected);
      const credit = model.credit.get(1) as TraceCredit;
      credit.cumulativeBytes += jcsBytesOf(expected);
      credit.nextOrdinal += 1;
      credit.cumulativeRecords += 1;
      queueTraceEmission(model, expected);
      pendingPub.index += 1;
      if (pendingPub.index >= pendingPub.records.length) {
        pendingPub = null;
        model.coverage.add('snapshot-complete');
      }
    };

    // §7.2: the app binds an instance of this attachment and then answers one
    // push; both are connection-local, so each generation binds its own id.
    const bindInstance = (): void => {
      const instanceId = `inst-${model.generation}`;
      expectTraceInbound(model, {
        v: 1, t: 'instance.bound', ch: 0, s: model.inboundObserved,
        instanceId, status: 'live', reason: '', bindNonce: NONCE_B,
      }, { ok: true, observed: true });
      model.instanceNonce = NONCE_B;
      model.instanceStatus.set(instanceId, 'live');
      model.coverage.add('instance-bound');
    };
    const ackPush = (): void => {
      const xferId = `xack-${ackCount}`;
      ackCount += 1;
      expectTraceInbound(model, {
        v: 1, t: 'prop.ack', ch: 0, s: model.inboundObserved,
        xferId, status: 'accepted', reason: '',
      }, { ok: true, observed: true });
      model.propAcks.set(xferId, { status: 'accepted', reason: '' });
      model.coverage.add('prop-ack');
    };

    // §2.2/I4: a timer callback of another synchronization attempt is a no-op
    // in every phase, which makes it the one safe interleaving anywhere.
    const foreignExpiry = (): void => {
      expect(link.expireIfDue({
        generation: model.generation, syncGeneration: (model.syncGeneration ?? 0) + 99,
      })).toBe(false);
      model.coverage.add('foreign-expiry');
    };

    const eligible = (): (() => void)[] => {
      const events: (() => void)[] = [];
      const live = model.phase === 'ACTIVE' || model.phase === 'REFRESHING';
      if (live) {
        // The lane is FIFO: a delta queues behind a pending snapshot, so it
        // is eligible only when no snapshot pull is outstanding.
        if (pendingPub === null) events.push(delta);
        events.push(snapshotPullOrStart, closeOrAllocate);
        if ([...model.allocations.values()].some((a) => a.state === 'PENDING')) events.push(open);
        if ([...model.allocations.values()].some((a) => a.state === 'OPEN')) events.push(emitOut);
        const grantChannels = [1, ...model.allocations.keys()];
        events.push(() => grantOn(grantChannels[Math.floor(random() * grantChannels.length)] as number));
        events.push(() => {
          expectTraceInbound(model, {
            v: 1, t: model.watching ? 'watch.stop' : 'watch.start', ch: 0, s: model.inboundObserved,
          }, { ok: true, observed: true });
          model.watching = !model.watching;
          model.coverage.add('watch');
        });
        events.push(bindInstance, ackPush);
        events.push(() => {
          const revision = model.nextRevision - 1;
          expectTraceInbound(model, {
            v: 1, t: 'prop.grant', ch: 0, s: model.inboundObserved, stateRevision: revision,
          }, { ok: true, observed: true });
          model.propagationFence = model.propagationFence === null ? revision : Math.max(model.propagationFence, revision);
          model.coverage.add('prop-grant');
        });
        events.push(() => {
          expectTraceInbound(model, { v: 1, t: 'ping', ch: 0, s: model.inboundObserved }, { ok: true, observed: true });
          model.coverage.add('ping');
        });
        events.push(() => {
          const capability = link.issueCapability({ purpose: 'credit-lane', direction: 'node-to-app', channel: 1 });
          expectTraceOutboundRefusal(model, capability, {
            v: 1, t: 'cat.delta', ch: 1, nodeId: 'node-9', upserts: [], removes: [],
          }, 'credit-node-mismatch');
          model.coverage.add('unauthorized-publish');
        });
      }
      if (model.emitted > model.settled) {
        events.push(() => { lastSettled = settleTraceHead(model); });
      }
      if (lastSettled !== null) {
        events.push(() => {
          expect(link.settleOutbound(link.transport(), lastSettled as Record<string, unknown>, true)).toBe(false);
          model.coverage.add('duplicate-settle');
        });
      }
      events.push(foreignExpiry);
      return events;
    };

    /**
     * §7.2/§6: the events that may cross the node hop's outbound space while
     * an authority image is staging — nothing here touches the inbound `s`
     * chain the image occupies. Before activation only the closed gate can be
     * probed; from REFRESHING on, established data traffic is admitted.
     */
    const outboundInterludes = (): TraceInterlude[] => {
      const events: TraceInterlude[] = [];
      if (model.phase === 'INITIAL_SYNC') {
        events.push({
          operational: false,
          run: () => {
            expectTraceOutboundRefusal(model, outboundCapFor(link), {
              v: 1, t: 'cat.delta', ch: 1, nodeId: NODE, upserts: [], removes: [],
            }, 'sync-state-invalid');
            model.coverage.add('closed-gate');
          },
        });
      }
      if (model.phase === 'ACTIVE' || model.phase === 'REFRESHING') {
        if (pendingPub === null) events.push({ operational: true, run: delta });
        if (model.emitted > model.settled) {
          events.push({ operational: false, run: () => { lastSettled = settleTraceHead(model); } });
        }
        if ([...model.allocations.values()].some((a) => a.state === 'OPEN')) {
          events.push({ operational: true, run: emitOut });
        }
        const grantChannels = [1, ...model.allocations.keys()];
        events.push({
          operational: false,
          run: () => grantOn(grantChannels[Math.floor(random() * grantChannels.length)] as number),
        });
      }
      events.push({ operational: false, run: foreignExpiry });
      return events;
    };

    const snapshotPullOrStart = (): void => {
      if (pendingPub === null) snapshotStart();
      else snapshotPull();
    };
    const closeOrAllocate = (): void => {
      if (model.allocations.size > 0) close();
      else allocate();
    };

    const filler = (count: number): void => {
      for (let i = 0; i < count; i += 1) {
        const events = eligible();
        step(events[Math.floor(random() * events.length)] as () => void);
      }
    };

    const reconnect = (): void => {
      reconnectTraceGeneration(model);
      lanes.clear();
      lastSettled = null;
      pendingPub = null;
    };

    // §3.3/N3-2/M2: the candidate's containers stay the caller's, at every
    // depth. The probe admits one delta built from caller-owned `upserts`
    // and `removes` arrays that share nothing with the expectation, then
    // rewrites the row, both arrays and their first entries in place: the
    // admitted record, its frozen copy included, is unchanged — and a lane
    // that rewrote the candidate during push cannot rewrite the expectation.
    const mutationProbe = (): void => {
      topUp(1);
      const credit = model.credit.get(1) as TraceCredit;
      const row = { ...pubRow('s-mut'), name: 'probe-name' };
      const callerRows = [row];
      const marker = `a-mut-${model.emitted}`;
      const callerRemoves = [marker];
      const expected = {
        v: 1, t: 'cat.delta', ch: 1, s: model.emitted, catSeq: credit.nextOrdinal,
        nodeId: NODE, upserts: [{ ...row }], removes: [marker],
      };
      const lane = laneFor(1);
      lane.push(NODE, {
        v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0,
        nodeId: NODE, upserts: callerRows, removes: callerRemoves,
      });
      const pulled = lane.pull();
      if (pulled === null) throw new Error('expected catalogue delta admission');
      expect(pulled.record).toEqual(expected);
      // Rewriting the caller's row and both of its arrays reaches nothing
      // the owner admitted: the expectation, derived before dispatch and
      // detached from the candidate, still holds field for field.
      row.name = 'mutated-by-caller';
      callerRows.push(pubRow('s-mut-2'));
      callerRemoves.push('mutated-by-caller');
      callerRemoves[0] = 'rewritten-by-caller';
      expect(pulled.record).toEqual(expected);
      expect((pulled.record.upserts as TrunkCatalogueSourceRow[])).toHaveLength(1);
      expect(pulled.record.removes).toEqual([marker]);
      expectDeepFrozen(pulled.record);
      credit.cumulativeBytes += jcsBytesOf(expected);
      credit.nextOrdinal += 1;
      credit.cumulativeRecords += 1;
      queueTraceEmission(model, expected);
      model.coverage.add('mutate-candidate');
    };

    assertTraceInvariants(model);
    runInterleaved(nodeHandshakeSteps(model));
    filler(12);

    // Mandatory outcomes the seeded draw must never decide on its own: the
    // instance binding of this generation, the app's answer to one push, and
    // a duplicate settlement of an already settled record.
    step(bindInstance);
    step(ackPush);
    // The catalogue lane is FIFO: a publish the interludes left in flight is
    // pulled to its end before the mandatory records below join the lane, and
    // the delta is not conditional on the draw — the outcome list requires it.
    step(() => {
      while (pendingPub !== null) snapshotPull();
    });
    step(delta);
    step(() => { lastSettled = settleTraceHead(model); });
    step(() => {
      expect(link.settleOutbound(link.transport(), lastSettled as Record<string, unknown>, true)).toBe(false);
      model.coverage.add('duplicate-settle');
    });
    step(mutationProbe);

    // Scheduled milestones: terminal grant, snapshot, refresh, fence+refresh.
    if (![...model.allocations.values()].some((a) => a.state === 'OPEN')) {
      step(allocate);
      step(open);
    }
    const openCh = [...model.allocations.values()].find((a) => a.state === 'OPEN')?.ch;
    if (openCh !== undefined) {
      step(emitOut);
      step(() => grantOn(openCh));
    }
    step(() => {
      while (pendingPub !== null) snapshotPull();
      snapshotStart();
    });
    step(snapshotPull);
    step(snapshotPull);
    runInterleaved(nodeRefreshSteps(model));
    step(() => {
      const revision = model.nextRevision - 1;
      expectTraceInbound(model, {
        v: 1, t: 'prop.grant', ch: 0, s: model.inboundObserved, stateRevision: revision,
      }, { ok: true, observed: true });
      model.propagationFence = revision;
      model.coverage.add('prop-grant');
    });
    runInterleaved(nodeRefreshSteps(model));

    // §4.2/I14: the seeded draw must not decide whether a close was exercised
    // — closing destroys the channel ledger and retires the handle.
    if (model.allocations.size === 0) step(allocate);
    step(close);

    // Unsuccessful outcome inside the alphabet: a duplicated inbound `s`.
    step(() => {
      expectTraceInbound(model, {
        v: 1, t: 'ping', ch: 0, s: model.inboundObserved - 1,
      }, { ok: false, code: 'link-sequence', observed: false, terminated: true });
      terminateTraceModel(model, 'link-sequence');
      model.coverage.add('duplicate-inbound');
    });
    step(reconnect);
    runInterleaved(nodeHandshakeSteps(model));
    filler(10);
    step(() => terminateTraceEvent(model, 'bye'));
    step(reconnect);
    runInterleaved(nodeHandshakeSteps(model));
    filler(6);

    const mandatory = [
      'hello', 'auth', 'ready', 'state-begin', 'state-part', 'state-end', 'activation',
      'cat-delta', 'allocate', 'term-opened', 'term-out', 'grant-catalogue', 'grant-terminal',
      'close', 'snapshot-begin', 'snapshot-complete', 'refresh-begin', 'refresh-part', 'prop-ack',
      'refresh-complete', 'watch', 'instance-bound', 'prop-grant', 'settle',
      'duplicate-settle', 'foreign-expiry', 'unauthorized-publish', 'ping', 'termination',
      'reconnect', 'duplicate-inbound', 'interleaved-sync', 'interleaved-refresh', 'closed-gate',
      'mutate-candidate',
    ];
    expect(mandatory.filter((name) => !model.coverage.has(name))).toEqual([]);
  });
});

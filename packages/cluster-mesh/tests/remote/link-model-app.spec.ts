// RM-C Lot F (REVIEW-f) — app-hop model-based trace against the independent
// reference model (link-trace-model.ts). Lifecycle, refresh steps, catalogue
// staging records, termination, reconnect and unsuccessful outcomes are all
// alphabet events; mandatory coverage is asserted at the end.
import { describe, expect, it } from 'vitest';
import type { TrunkCatalogueSourceRow } from '../../src/trunk/catalogue.js';
import type { TrunkLinkOwner } from '../../src/trunk/link.js';
import {
  TRUNK_TEST_ATTACHMENT, createTrunkTestLink, outboundCapFor, terminalCapFor,
} from './link-testkit.js';
import {
  TRACE_CHANNELS, assertTraceInvariants, createTraceModel, expectTraceInbound,
  mulberry32, appHandshakeSteps, appRefreshSteps, expectTraceOutboundRefusal,
  queueTraceEmission, reconnectTraceGeneration, settleTraceHead, termInSyncRecord, termOpenRecord,
  terminateTraceEvent, tracePropagationDecision, terminateTraceModel, type TraceAllocation, type TraceModel, type TraceSlice,
} from './link-trace-model.js';

const NODE = 'node-1';
const NONCE_B = 'BBBBBBBBBBBBBBBBBBBBBB';
const catRow = (sid: string): TrunkCatalogueSourceRow => ({
  sid, name: `name-${sid}`, workspaceLabel: `ws-${sid}`, cliHost: 'cli-1',
  workStatus: '_working', terminalHost: NODE, startedAt: '2026-12-11T00:00:00.000Z',
});
const resumeInput = (ch: number, epoch: number | null): Parameters<TrunkLinkOwner['translateResume']>[1] => ({
  sid: `sess-${ch}`, nodeId: NODE, ch, mode: 'observe', afterSeq: 0, receivedSegBytes: 0,
  cols: 80, rows: 24, epoch, lastAckedInSeq: 0, generation: 1, incarnation: 1,
});

describe('RM-C Lot F app-hop trace (independent model, §6)', () => {
  it('holds I1-I18 with lifecycle inside the alphabet and mandatory coverage', () => {
    const clock = { t: 2_000_000 };
    const authority = { revision: 0 };
    const link = createTrunkTestLink({
      attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: ['node-1', 'node-2'], role: 'app',
      now: () => clock.t, deadlineMs: 15_000, currentAuthorityRevision: () => authority.revision,
    });
    const model: TraceModel = createTraceModel(link, 'app');
    const random = mulberry32(0x5eed_0002);
    let lastSettled: Record<string, unknown> | null = null;
    let resumeCount = 0;
    let snapCount = 0;
    let pendingStage: { snapId: string; rows: TrunkCatalogueSourceRow[] } | null = null;

    const step = (fn: () => void): void => {
      model.clock = clock.t;
      fn();
      assertTraceInvariants(model);
      clock.t += 20;
    };
    const runSteps = (steps: (() => void)[]): void => {
      for (const fn of steps) step(fn);
    };

    const attachSurface = (): void => {
      model.surface = link.attachCatalogue({ nodeId: NODE });
      model.coverage.add('attach-surface');
    };

    const resume = (): void => {
      const ch = TRACE_CHANNELS.find((candidate) => !model.allocations.has(candidate)) as number;
      resumeCount += 1;
      const epoch = resumeCount % 2 === 1 ? 1 : null;
      const input = resumeInput(ch, epoch);
      const translated = link.translateResume(terminalCapFor(link), input);
      if (!translated.ok) throw new Error(`expected resume translation: ${translated.code}`);
      // §7.2: the app translates the browser resume into the prescribed pair.
      const expected = [termOpenRecord(ch, model.emitted, input.sid, input)];
      if (epoch !== null) expected.push(termInSyncRecord(ch, model.emitted + 1, input));
      expect(translated.records).toEqual(expected);
      for (const record of expected) queueTraceEmission(model, record);
      model.allocations.set(ch, {
        ch, sid: `sess-${ch}`, nodeId: NODE, state: 'PENDING', handle: translated.handle,
      });
      model.coverage.add('resume');
    };

    const reopen = (): void => {
      const allocation = [...model.allocations.values()][0] as TraceAllocation;
      const reopened = link.reopenTerminal(terminalCapFor(link), allocation.handle, {
        mode: 'observe', afterSeq: 40, receivedSegBytes: 12, cols: 120, rows: 40,
      });
      if (!reopened.ok) throw new Error(`expected reopen: ${reopened.code}`);
      const expected = termOpenRecord(allocation.ch, model.emitted, allocation.sid, {
        mode: 'observe', afterSeq: 40, receivedSegBytes: 12, cols: 120, rows: 40,
      });
      expect(reopened.record).toEqual(expected);
      queueTraceEmission(model, expected);
      model.coverage.add('reopen');
    };

    const close = (): void => {
      const allocation = [...model.allocations.values()][0] as TraceAllocation;
      expect(link.closeTerminal(terminalCapFor(link), allocation.handle))
        .toMatchObject({ ok: true, ch: allocation.ch });
      model.allocations.delete(allocation.ch);
      model.retiredAllocations.push(allocation);
      model.coverage.add('close');
    };

    const stagePart = (): void => {
      if (model.surface === null || pendingStage !== null) throw new Error('staging not eligible');
      snapCount += 1;
      const snapId = `snap-in-${snapCount}`;
      const rows = [catRow('s-00'), catRow('s-01'), catRow('s-02')];
      const record = {
        v: 1, t: 'cat.snapshot.part', ch: 1, s: model.inboundObserved,
        catSeq: model.catSeqNext, nodeId: NODE, snapId, part: 0, rows,
      };
      expect(model.surface.stage(record)).toEqual({ ok: true });
      model.inboundObserved += 1;
      model.catSeqNext += 1;
      pendingStage = { snapId, rows };
      model.openStaging = { nodeId: NODE, snapId, rows };
      model.coverage.add('snapshot-partial');
    };

    const stageEnd = (): void => {
      if (model.surface === null || pendingStage === null) throw new Error('no pending staging');
      const record = {
        v: 1, t: 'cat.snapshot.end', ch: 1, s: model.inboundObserved,
        catSeq: model.catSeqNext, nodeId: NODE, snapId: pendingStage.snapId,
        partCount: 1, totalRows: pendingStage.rows.length, truncatedRows: 0,
      };
      expect(model.surface.stage(record)).toEqual({ ok: true });
      model.inboundObserved += 1;
      model.catSeqNext += 1;
      model.slices.set(NODE, {
        snapId: pendingStage.snapId, rows: pendingStage.rows, truncatedRows: 0, fresh: true,
      });
      pendingStage = null;
      model.openStaging = null;
      model.coverage.add('snapshot-complete');
    };

    const deltaIn = (): void => {
      if (model.surface === null) throw new Error('no surface');
      const slice = model.slices.get(NODE) as TraceSlice;
      const added = catRow('s-03');
      const record = {
        v: 1, t: 'cat.delta', ch: 1, s: model.inboundObserved, catSeq: model.catSeqNext,
        nodeId: NODE, upserts: [added], removes: ['s-00'],
      };
      expect(model.surface.stage(record)).toEqual({ ok: true });
      model.inboundObserved += 1;
      model.catSeqNext += 1;
      const rows = [...slice.rows.filter((row) => row.sid !== 's-00'), added]
        .sort((a, b) => (a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : 0));
      model.slices.set(NODE, { ...slice, rows });
      model.coverage.add('cat-delta-in');
    };

    const unauthorizedStage = (): void => {
      if (model.surface === null) throw new Error('no surface');
      const record = {
        v: 1, t: 'cat.snapshot.part', ch: 1, s: model.inboundObserved,
        catSeq: model.catSeqNext, nodeId: 'node-9', snapId: 'snap-x', part: 0, rows: [catRow('s-00')],
      };
      expect(model.surface.stage(record)).toEqual({
        ok: false, code: 'catalogue-node-mismatch', closesLink: true, preAdmission: false,
      });
      model.inboundObserved += 1;
      terminateTraceModel(model, 'catalogue-node-mismatch');
      pendingStage = null;
      model.coverage.add('unauthorized-catalogue');
    };

    // §7.2: the push is answered from the image this connection holds, so the
    // trace's expectation is derived from the model's committed contents — an
    // image that revokes the instance, one that withholds the session grant,
    // and one that is still staging each answer differently.
    const propPush = (): void => {
      const xferId = `x-${model.generation}-${model.inboundObserved}`;
      const fields = {
        instanceId: 'inst-1',
        fromMeshId: TRUNK_TEST_ATTACHMENT.meshId,
        fromTenantId: TRUNK_TEST_ATTACHMENT.tenantId,
        resourceKind: 'session',
      };
      const decision = tracePropagationDecision(model, fields);
      const result = expectTraceInbound(model, {
        v: 1, t: 'prop.push', ch: 0, s: model.inboundObserved,
        xferId, ...fields, fromEnrolmentRef: 'er-2', resourceId: 'res-1', meta: {},
      }, { ok: true, observed: true });
      if (!result.ok) throw new Error('expected prop.push admission');
      const ack = {
        v: 1, t: 'prop.ack', ch: 0, s: model.emitted, xferId,
        status: decision.status, reason: decision.reason,
      };
      expect(result.emitted).toEqual([ack]);
      queueTraceEmission(model, ack);
      model.coverage.add('prop-push');
    };

    const eligible = (): (() => void)[] => {
      const events: (() => void)[] = [];
      const live = model.phase === 'ACTIVE' || model.phase === 'REFRESHING';
      if (live) {
        if (TRACE_CHANNELS.some((ch) => !model.allocations.has(ch))) events.push(resume);
        if (model.allocations.size > 0) events.push(reopen, close);
        if (model.surface !== null && pendingStage === null) events.push(stagePart);
        if (pendingStage !== null) events.push(stageEnd);
        if (model.slices.get(NODE)?.fresh && pendingStage === null) events.push(deltaIn);
        events.push(() => {
          // §3.1 boundary: the subscription family is received, not originated,
          // through this dispatcher — a lifecycle capability refuses it.
          expectTraceOutboundRefusal(model, outboundCapFor(link), { v: 1, t: 'watch.start', ch: 0 }, 'sync-state-invalid');
          model.coverage.add('watch-out-refused');
        });
        events.push(() => {
          expectTraceInbound(model, { v: 1, t: 'ping', ch: 0, s: model.inboundObserved }, { ok: true, observed: true });
          model.coverage.add('ping');
        });
        events.push(() => {
          expectTraceInbound(model, {
            v: 1, t: 'instance.bound', ch: 0, s: model.inboundObserved,
            instanceId: 'inst-1', status: 'live', reason: '', bindNonce: NONCE_B,
          }, { ok: false, code: 'record-not-admitted', observed: true, terminated: false });
          model.coverage.add('instance-bound-refusal');
        });
        events.push(() => {
          expectTraceInbound(model, {
            v: 1, t: 'term.out', ch: 2, s: model.inboundObserved, sid: 'sess-2',
            incarnation: 1, firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: 'QQ==',
          }, { ok: false, code: 'record-not-admitted', observed: true, terminated: false });
          model.coverage.add('term-inbound-refusal');
        });
        events.push(propPush);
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
      events.push(() => {
        expect(link.expireIfDue({
          generation: model.generation, syncGeneration: (model.syncGeneration ?? 0) + 99,
        })).toBe(false);
        model.coverage.add('foreign-expiry');
      });
      return events;
    };

    const filler = (count: number): void => {
      for (let i = 0; i < count; i += 1) {
        const events = eligible();
        step(events[Math.floor(random() * events.length)] as () => void);
      }
    };

    const reconnect = (): void => {
      reconnectTraceGeneration(model);
      lastSettled = null;
      pendingStage = null;
    };

    assertTraceInvariants(model);
    runSteps(appHandshakeSteps(model, authority));
    step(attachSurface);
    filler(10);
    // Plan 0 carries the session grant: the push is accepted.
    step(propPush);

    if (model.allocations.size === 0) step(resume);
    step(reopen);
    step(close);

    if (!model.slices.has(NODE)) {
      step(stagePart);
      step(stageEnd);
    }
    step(deltaIn);
    // The outbound queue admits one state.part at a time: drain it first.
    while (model.emitted > model.settled) {
      step(() => { lastSettled = settleTraceHead(model); });
    }
    runSteps(appRefreshSteps(model, authority, true));
    // Plan 1 revokes the generation-1 instance: the image outranks the
    // connection-local binding, so the same push is refused for that reason.
    step(propPush);

    // Incomplete staging, then an unauthorized record: the committed slice
    // must survive both verbatim, and the link terminates on the refusal.
    step(stagePart);
    step(unauthorizedStage);
    step(reconnect);
    runSteps(appHandshakeSteps(model, authority));
    step(attachSurface);
    filler(10);
    // Plan 2 withholds the session grant: the same push is refused, not granted.
    step(propPush);
    step(() => terminateTraceEvent(model, 'bye'));
    step(reconnect);
    runSteps(appHandshakeSteps(model, authority));
    step(attachSurface);
    filler(6);

    const mandatory = [
      'hello', 'auth', 'ready', 'state-begin', 'state-part', 'state-end', 'state-applied',
      'activation', 'attach-surface', 'resume', 'reopen', 'close', 'snapshot-partial',
      'snapshot-complete', 'cat-delta-in', 'unauthorized-catalogue', 'refresh-begin',
      'refresh-part', 'refresh-applied', 'refresh-complete', 'refused-active', 'watch-out-refused',
      'ping', 'instance-bound-refusal', 'term-inbound-refusal', 'prop-push', 'settle',
      'duplicate-settle', 'foreign-expiry', 'termination', 'reconnect',
    ];
    expect(mandatory.filter((name) => !model.coverage.has(name))).toEqual([]);
  });
});

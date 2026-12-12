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
  expectTracePropagation, queueTraceEmission, reconnectTraceGeneration,
  runTraceInterleaved, settleTraceHead, termInSyncRecord, termOpenRecord,
  terminateTraceEvent, tracePropagationDecision,
  terminateTraceModel, type TraceAllocation, type TraceInterlude, type TraceModel,
  type TracePropAck, type TracePropagationFields, type TraceSlice, type TraceSteps,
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

    // §7.2/N3-1: the push is answered from the image this connection holds, so
    // the trace's expectation is derived from the model's committed contents.
    // Each dimension is probed alone — the granted tuple, the sender mesh, the
    // sender tenant, the resource kind, a revoked instance — so an image whose
    // grant admits everything cannot pass as the one that admitted exactly its
    // granted tuple; a staging image answers the same probe unvalidated.
    const sessionTuple: TracePropagationFields = {
      fromMeshId: TRUNK_TEST_ATTACHMENT.meshId,
      fromTenantId: TRUNK_TEST_ATTACHMENT.tenantId,
      resourceKind: 'session',
    };
    const artifactTuple: TracePropagationFields = {
      fromMeshId: TRUNK_TEST_ATTACHMENT.meshId,
      fromTenantId: `${TRUNK_TEST_ATTACHMENT.tenantId}-b`,
      resourceKind: 'artifact',
    };
    const ACCEPTED: TracePropAck = { status: 'accepted', reason: '' };
    const NOT_ALLOWED: TracePropAck = { status: 'refused', reason: 'propagation-not-allowed' };
    const REVOKED: TracePropAck = { status: 'refused', reason: 'instance-revoked' };
    let probeCount = 0;
    const propProbe = (fields: TracePropagationFields, expected: TracePropAck): void => {
      probeCount += 1;
      step(() => {
        const decision = expectTracePropagation(model, fields, `x-${model.generation}-${probeCount}`);
        expect(decision).toEqual(expected);
        model.coverage.add('prop-push');
      });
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
        events.push(() => {
          // The drawn probe only widens coverage; the deterministic matrix in
          // the scenario below pins every dimension of the answer itself.
          const fields: TracePropagationFields = { ...sessionTuple, instanceId: 'inst-1' };
          const xferId = `x-${model.generation}-${model.inboundObserved}`;
          expect(expectTracePropagation(model, fields, xferId))
            .toEqual(tracePropagationDecision(model, fields));
          model.coverage.add('prop-push');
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
     * §6/N2-5: the app's authority image occupies its outbound space, so the
     * interleaving comes from the inbound space and from settlement, neither
     * of which allocates an `s` the image chain needs. A ping is admitted in
     * every live phase (maintenance family), and settlement only ever removes
     * the queue head.
     */
    const inboundInterludes = (): TraceInterlude[] => {
      const events: TraceInterlude[] = [];
      if (model.phase !== 'HANDSHAKING') {
        events.push({
          operational: true,
          run: () => {
            expectTraceInbound(model, { v: 1, t: 'ping', ch: 0, s: model.inboundObserved }, { ok: true, observed: true });
            model.coverage.add('ping');
          },
        });
      }
      if (model.emitted > model.settled) {
        events.push({ operational: false, run: () => { lastSettled = settleTraceHead(model); } });
      }
      events.push({ operational: false, run: foreignExpiry });
      return events;
    };

    /**
     * §6/N2-5/N3-3: lifecycle and refresh are generated interleavings, one
     * checked record per step — after each synchronization record the trace
     * draws one inbound-space event, and while the image is incomplete it must
     * draw one that actually lands. The image's own `s` chain stays
     * consecutive because nothing drawn here allocates from the outbound space.
     */
    const runInterleaved = (steps: TraceSteps): void => {
      runTraceInterleaved(model, random, steps, step, inboundInterludes);
    };

    const filler = (count: number): void => {
      for (let i = 0; i < count; i += 1) {
        const events = eligible();
        step(events[Math.floor(random() * events.length)] as () => void);
      }
    };

    // The outbound queue admits one record at a time and bounds its pending
    // set: every ack the probes emit is settled before the next image begins.
    const drainOutbound = (): void => {
      while (model.emitted > model.settled) {
        step(() => { lastSettled = settleTraceHead(model); });
      }
    };

    const reconnect = (): void => {
      reconnectTraceGeneration(model);
      lastSettled = null;
      pendingStage = null;
    };

    assertTraceInvariants(model);
    runInterleaved(appHandshakeSteps(model, authority));
    step(attachSurface);
    filler(10);
    // Image 0 grants the session pair: the granted tuple is accepted, and each
    // other dimension of the same tuple is refused on its own.
    propProbe({ ...sessionTuple, instanceId: 'inst-1' }, ACCEPTED);
    propProbe({ ...sessionTuple, instanceId: 'inst-1', resourceKind: 'artifact' }, NOT_ALLOWED);
    propProbe({ ...sessionTuple, instanceId: 'inst-1', fromTenantId: `${TRUNK_TEST_ATTACHMENT.tenantId}-b` }, NOT_ALLOWED);
    propProbe({ ...sessionTuple, instanceId: 'inst-1', fromMeshId: `${TRUNK_TEST_ATTACHMENT.meshId}-b` }, NOT_ALLOWED);
    // Image 0 revokes nothing: the instance the next images revoke is granted.
    propProbe({ ...sessionTuple, instanceId: 'inst-x' }, ACCEPTED);

    if (model.allocations.size === 0) step(resume);
    step(reopen);
    step(close);

    // Complete one committed slice: the seeded draw may already have staged
    // its first part, in which case only the end is still owed.
    if (!model.slices.has(NODE)) {
      if (pendingStage === null) step(stagePart);
      step(stageEnd);
    }
    step(deltaIn);
    // The outbound queue admits one state.part at a time: drain it first.
    drainOutbound();
    // §6/I6: a live terminal allocation is present for the whole refresh, so
    // the trace proves an authority refresh does not rebind, retire or reset
    // connection-local terminal state — the same handle stays current, the
    // binding keeps its session and its state, and the queue is untouched.
    if (model.allocations.size === 0) step(resume);
    const liveCh = [...model.allocations.keys()][0] as number;
    const liveBinding = model.allocations.get(liveCh) as TraceAllocation;
    const liveHandle = liveBinding.handle;
    const liveState = liveBinding.state;
    model.coverage.add('refresh-live-binding');
    runInterleaved(appRefreshSteps(model, authority, true, { ...sessionTuple, instanceId: 'inst-2' }));
    expect(liveHandle.isCurrent()).toBe(true);
    expect(liveHandle.state()).toBe(liveState);
    expect(model.allocations.get(liveCh)).toBe(liveBinding);
    expect(link.binding(liveCh)).toMatchObject({
      ch: liveCh, sid: liveBinding.sid, nodeId: liveBinding.nodeId, state: liveState,
    });
    // Image 1 revokes the generation-1 instance and withholds the session
    // grant: the revocation outranks the connection-local binding, and the
    // tuple the image dropped is refused for an unrevoked instance too.
    propProbe({ ...sessionTuple, instanceId: 'inst-1' }, REVOKED);
    propProbe({ ...sessionTuple, instanceId: 'inst-2' }, NOT_ALLOWED);
    // Image 1 revokes inst-1 only: inst-x is refused for want of a grant,
    // not by revocation — the reason distinguishes the two contents.
    propProbe({ ...sessionTuple, instanceId: 'inst-x' }, NOT_ALLOWED);
    drainOutbound();

    // Incomplete staging, then an unauthorized record: the committed slice
    // must survive both verbatim, and the link terminates on the refusal.
    step(stagePart);
    step(unauthorizedStage);
    step(reconnect);
    runInterleaved(appHandshakeSteps(model, authority));
    step(attachSurface);
    filler(10);
    // Image 2 carries the artifact grant at another tenant: that tuple is
    // accepted, while the session grant this image dropped and each other
    // dimension of the artifact tuple are refused.
    propProbe({ ...artifactTuple, instanceId: 'inst-2' }, ACCEPTED);
    propProbe({ ...artifactTuple, instanceId: 'inst-2', resourceKind: 'session' }, NOT_ALLOWED);
    propProbe({ ...artifactTuple, instanceId: 'inst-2', fromTenantId: TRUNK_TEST_ATTACHMENT.tenantId }, NOT_ALLOWED);
    propProbe({ ...sessionTuple, instanceId: 'inst-2' }, NOT_ALLOWED);
    // §7.2/M1: image 2 revokes inst-x ahead of its artifact grant, and the
    // inst-1 revocation of image 1 is gone — absence is observed, not assumed.
    propProbe({ ...artifactTuple, instanceId: 'inst-x' }, REVOKED);
    propProbe({ ...artifactTuple, instanceId: 'inst-1' }, ACCEPTED);
    drainOutbound();
    step(() => terminateTraceEvent(model, 'bye'));
    step(reconnect);
    runInterleaved(appHandshakeSteps(model, authority));
    step(attachSurface);
    filler(6);
    // Image 3 revokes inst-x and grants nothing: the granted tuple of every
    // earlier image is refused, inst-x by revocation, the rest for want of a
    // grant — the last image's contents are observed like the others.
    propProbe({ ...sessionTuple, instanceId: 'inst-x' }, REVOKED);
    propProbe({ ...sessionTuple, instanceId: 'inst-2' }, NOT_ALLOWED);
    propProbe({ ...artifactTuple, instanceId: 'inst-2' }, NOT_ALLOWED);
    drainOutbound();

    const mandatory = [
      'hello', 'auth', 'ready', 'state-begin', 'state-part', 'state-end', 'state-applied',
      'activation', 'attach-surface', 'resume', 'reopen', 'close', 'snapshot-partial',
      'snapshot-complete', 'cat-delta-in', 'unauthorized-catalogue', 'refresh-begin',
      'refresh-part', 'refresh-applied', 'refresh-complete', 'refused-active', 'watch-out-refused',
      'ping', 'instance-bound-refusal', 'term-inbound-refusal', 'prop-push',
      'staged-propagation', 'settle',
      'duplicate-settle', 'foreign-expiry', 'termination', 'reconnect', 'interleaved-sync',
      'interleaved-refresh', 'refresh-live-binding',
    ];
    expect(mandatory.filter((name) => !model.coverage.has(name))).toEqual([]);
  });
});

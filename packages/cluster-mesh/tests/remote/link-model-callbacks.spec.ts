// RM-C Lot F (REVIEW-f) — delayed callbacks, deadlines and exactly-once
// observation, driven against the independent model. The app hop's inbound
// space is `node-to-app`; settlement requires a queued head; timer checks
// run against armed, expired deadlines with the fake clock.
import { describe, expect, it } from 'vitest';
import type { TrunkCatalogueSourceRow } from '../../src/trunk/catalogue.js';
import { TRUNK_TEST_ATTACHMENT, createTrunkTestLink } from './link-testkit.js';
import {
  assertTraceInvariants, appHandshakeSteps, createTraceModel, expectTraceInbound,
  reconnectTraceGeneration, runTraceSteps, terminateTraceModel, type TraceModel, type TraceSteps,
} from './link-trace-model.js';

const NODE = 'node-1';
const catRow = (sid: string): TrunkCatalogueSourceRow => ({
  sid, name: `name-${sid}`, workspaceLabel: `ws-${sid}`, cliHost: 'cli-1',
  workStatus: '_working', terminalHost: NODE, startedAt: '2026-12-11T00:00:00.000Z',
});

const appModel = (clock: { t: number }): { model: TraceModel; authority: { revision: number } } => {
  const authority = { revision: 0 };
  const link = createTrunkTestLink({
    attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: ['node-1', 'node-2'], role: 'app',
    now: () => clock.t, deadlineMs: 15_000, currentAuthorityRevision: () => authority.revision,
  });
  return { model: createTraceModel(link, 'app'), authority };
};

const runSteps = (model: TraceModel, clock: { t: number }, steps: TraceSteps): void => {
  runTraceSteps(model, steps, (fn) => {
    model.clock = clock.t;
    fn();
    assertTraceInvariants(model);
    clock.t += 20;
  });
};

const activatedApp = (clock: { t: number }): { model: TraceModel; authority: { revision: number } } => {
  const { model, authority } = appModel(clock);
  runSteps(model, clock, appHandshakeSteps(model, authority));
  return { model, authority };
};

describe('RM-C Lot F delayed callbacks and deadlines (I1, I4, I10)', () => {
  it('observes nothing from a stale transport, a delayed completion or a retired receiver', () => {
    const clock = { t: 3_000_000 };
    const { model, authority } = activatedApp(clock);
    const { link } = model;
    model.surface = link.attachCatalogue({ nodeId: NODE });
    const rows = [catRow('s-00'), catRow('s-01'), catRow('s-02')];
    const part = {
      v: 1, t: 'cat.snapshot.part', ch: 1, s: model.inboundObserved,
      catSeq: model.catSeqNext, nodeId: NODE, snapId: 'snap-1', part: 0, rows,
    };
    expect(model.surface.stage(part)).toEqual({ ok: true });
    model.inboundObserved += 1;
    model.catSeqNext += 1;
    model.openStaging = { nodeId: NODE, snapId: 'snap-1', rows };
    const end = {
      v: 1, t: 'cat.snapshot.end', ch: 1, s: model.inboundObserved, catSeq: model.catSeqNext,
      nodeId: NODE, snapId: 'snap-1', partCount: 1, totalRows: 3, truncatedRows: 0,
    };
    expect(model.surface.stage(end)).toEqual({ ok: true });
    model.inboundObserved += 1;
    model.catSeqNext += 1;
    model.openStaging = null;
    model.slices.set(NODE, { snapId: 'snap-1', rows, truncatedRows: 0, fresh: true });
    assertTraceInvariants(model);

    const staleTransport = link.transport();
    const head = link.admittedOutbound()[0];
    expect(head).toBeDefined();
    // The app's inbound counter is the node-to-app space, modelled above.
    expect(link.snapshot().sequences['node-to-app']).toBe(model.inboundObserved);
    const inboundBefore = model.inboundObserved;
    const staleSurface = model.surface;

    reconnectTraceGeneration(model);
    runSteps(model, clock, appHandshakeSteps(model, authority));
    // I1/I10 — a callback of the replaced transport observes nothing at all.
    expect(link.dispatchInbound(staleTransport, {
      v: 1, t: 'ping', ch: 0, s: inboundBefore,
    })).toMatchObject({ ok: false, code: 'stale-transport', observed: false, terminated: false });
    expect(link.snapshot().sequences['node-to-app']).toBe(model.inboundObserved);
    // I10 — a delayed completion settles nothing (the head was required).
    expect(link.settleOutbound(staleTransport, head as Record<string, unknown>, true)).toBe(false);
    // I4 — a delayed timer of the previous generation expires nothing.
    expect(link.expireIfDue({
      generation: model.generation - 1, syncGeneration: link.syncGeneration(),
    })).toBe(false);
    expect(link.termination()).toBeNull();
    assertTraceInvariants(model);
    expect(staleSurface.slice(NODE)).toBeNull();

    // I3 — termination retires the current surface; the committed slice
    // stays verbatim on the owner read (freshness is generation-scoped).
    const current = link.attachCatalogue({ nodeId: NODE });
    model.surface = current;
    link.terminate('bye', { lifecycleToken: link.lifecycleToken() });
    terminateTraceModel(model, 'bye');
    expect(current.slice(NODE)).toBeNull();
    expect(current.sliceFor(TRUNK_TEST_ATTACHMENT, NODE)).toBeNull();
    assertTraceInvariants(model);
    expect(link.catalogueSlice(NODE)?.rows).toEqual(rows);
  });

  it('terminates before admission on an untrustworthy envelope and retires the receiver', () => {
    const clock = { t: 8_000_000 };
    const { model } = activatedApp(clock);
    const { link } = model;
    const surface = link.attachCatalogue({ nodeId: NODE });
    model.surface = surface;
    const rows = [catRow('s-00'), catRow('s-01')];
    const part = {
      v: 1, t: 'cat.snapshot.part', ch: 1, s: model.inboundObserved,
      catSeq: model.catSeqNext, nodeId: NODE, snapId: 'snap-1', part: 0, rows,
    };
    expect(surface.stage(part)).toEqual({ ok: true });
    model.inboundObserved += 1;
    model.catSeqNext += 1;
    const end = {
      v: 1, t: 'cat.snapshot.end', ch: 1, s: model.inboundObserved, catSeq: model.catSeqNext,
      nodeId: NODE, snapId: 'snap-1', partCount: 1, totalRows: rows.length, truncatedRows: 0,
    };
    expect(surface.stage(end)).toEqual({ ok: true });
    model.inboundObserved += 1;
    model.catSeqNext += 1;
    model.slices.set(NODE, { snapId: 'snap-1', rows, truncatedRows: 0, fresh: true });
    assertTraceInvariants(model);

    // §7.2: an envelope the link cannot trust closes it before any slot is
    // observed, and the termination says the record was never admitted.
    model.clock = clock.t;
    expectTraceInbound(model, { v: 1, t: 'not-a-trunk-record', ch: 0 }, {
      ok: false, code: 'trunk_schema_unknown_type', observed: false, terminated: true,
    });
    terminateTraceModel(model, 'trunk_schema_unknown_type', true);
    expect(link.termination()).toEqual({ code: 'trunk_schema_unknown_type', preAdmission: true });
    // I3 — the retired receiver reads nothing, while the owner keeps the last
    // fully applied slice as history (§4.3).
    expect(surface.slice(NODE)).toBeNull();
    expect(surface.sliceFor(TRUNK_TEST_ATTACHMENT, NODE)).toBeNull();
    assertTraceInvariants(model);
    expect(link.catalogueSlice(NODE)?.rows).toEqual(rows);
  });

  it('expires an armed deadline only for the armed attempt, at or after it', () => {
    const clock = { t: 4_000_000 };
    const { model, authority } = appModel(clock);
    runSteps(model, clock, appHandshakeSteps(model, authority).slice(0, 3));
    expect(model.deadlineAt).toBe(4_000_040 + 15_000);
    // Before the deadline even the armed attempt expires nothing.
    model.clock = clock.t;
    expect(model.link.expireIfDue({ generation: 1, syncGeneration: 1 })).toBe(false);
    // At the deadline, stale attempts expire nothing; the armed one does.
    clock.t = model.deadlineAt;
    model.clock = clock.t;
    expect(model.link.expireIfDue({ generation: 1, syncGeneration: 99 })).toBe(false);
    expect(model.link.expireIfDue({ generation: 0, syncGeneration: 1 })).toBe(false);
    expect(model.link.termination()).toBeNull();
    expect(model.link.expireIfDue({ generation: 1, syncGeneration: 1 })).toBe(true);
    terminateTraceModel(model, 'sync-state-invalid');
    assertTraceInvariants(model);
  });

  it('refuses inbound at the deadline even when no timer callback ran', () => {
    const clock = { t: 5_000_000 };
    const { model, authority } = appModel(clock);
    // hello, auth, ready: the deadline is armed and the real timer cannot
    // fire within this fake-clock test.
    runSteps(model, clock, appHandshakeSteps(model, authority).slice(0, 3));
    clock.t = model.deadlineAt as number;
    model.clock = clock.t;
    expectTraceInbound(model, {
      v: 1, t: 'ping', ch: 0, s: model.inboundObserved,
    }, { ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
    terminateTraceModel(model, 'sync-state-invalid');
    assertTraceInvariants(model);
  });

  it('refuses a duplicated inbound s and a gapped inbound s, observing neither twice', () => {
    const clock = { t: 6_000_000 };
    const { model } = activatedApp(clock);
    const ping = { v: 1, t: 'ping', ch: 0, s: model.inboundObserved };
    expectTraceInbound(model, ping, { ok: true, observed: true });
    assertTraceInvariants(model);
    // The same record again: its slot is already consumed — observation of
    // the duplicate fails and terminates, with no second advance.
    expectTraceInbound(model, ping, {
      ok: false, code: 'link-sequence', observed: false, terminated: true,
    });
    terminateTraceModel(model, 'link-sequence');
    assertTraceInvariants(model);

    const clock2 = { t: 7_000_000 };
    const { model: gapped } = activatedApp(clock2);
    expectTraceInbound(gapped, {
      v: 1, t: 'ping', ch: 0, s: gapped.inboundObserved + 1,
    }, { ok: false, code: 'link-sequence', observed: false, terminated: true });
    terminateTraceModel(gapped, 'link-sequence');
    assertTraceInvariants(gapped);
  });
});

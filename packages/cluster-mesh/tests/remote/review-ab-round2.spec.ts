import { describe, expect, it, vi } from 'vitest';
import { trunkOutboundVerdict } from '../../src/trunk/lifecycle.js';
import { validateTrunkEnvelope } from '../../src/trunk/records.js';
import { createTrunkCreditLane } from '../../src/trunk/credit.js';
import { buildTrunkCatalogueSnapshot, createTrunkCatalogueStaging } from '../../src/trunk/catalogue.js';
import { buildTrunkAuthorityImage } from '../../src/trunk/state-sync.js';
import {
  activateTrunkApp, activateTrunkLink, createTrunkTestLink, finishTrunkHandshake, outboundCapFor,
  TRUNK_TEST_ATTACHMENT, trunkTestActive, trunkTestAuth, trunkTestEmptyImage, trunkTestHello,
  trunkTestReady, withoutS,
} from './link-testkit.js';

const owner = (role: 'app' | 'node', options: {
  now?: () => number;
  currentAuthorityRevision?: () => number;
} = {}) => createTrunkTestLink({
  attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: ['node-1'], role, ...options,
});
const ping = { v: 1, t: 'ping', ch: 0 };
const delta = {
  v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-1', upserts: [], removes: ['s-1'],
};

describe('round 2 link admission and lifecycle', () => {
  it('keeps observation private and scopes outbound capability use', () => {
    const link = owner('node');
    activateTrunkLink(link);
    expect(link.operations()).not.toHaveProperty('issueCapability');
    expect(link.operations()).not.toHaveProperty('lifecycleToken');
    const staging = link.issueCapability({ purpose: 'catalogue-staging', direction: 'node-to-app' });
    const before = link.snapshot();
    expect(link.dispatchOutbound(staging, ping)).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.snapshot()).toEqual(before);
    expect(link).not.toHaveProperty('observeInboundRecord');
  });

  it('requires validated domain commands for state.applied and term.open', () => {
    const node = owner('node');
    const transport = node.transport();
    expect(node.dispatchInbound(transport, trunkTestHello(0)).ok).toBe(true);

    finishTrunkHandshake(node);
    const image = trunkTestEmptyImage(2);
    const { s: _s, ...active } = trunkTestActive(image);
    const before = node.snapshot();
    expect(node.dispatchOutbound(outboundCapFor(node), { ...active, t: 'state.applied' }).ok).toBe(false);
    expect(node.snapshot()).toEqual(before);

    const app = owner('app');
    activateTrunkApp(app);
    const appBefore = app.snapshot();
    expect(app.dispatchOutbound(outboundCapFor(app), {
      v: 1, t: 'term.open', ch: 2, sid: 's-1', mode: 'observe',
      afterSeq: 0, receivedSegBytes: 0, cols: 80, rows: 24,
    }).ok).toBe(false);
    expect(app.snapshot()).toEqual(appBefore);
  });

  it('rechecks the current app authority after the node acknowledges the staged revision', () => {
    let revision = 1;
    const app = owner('app', { currentAuthorityRevision: () => revision });
    const cap = outboundCapFor(app);
    expect(app.dispatchOutbound(cap, withoutS(trunkTestHello(0))).ok).toBe(true);
    finishTrunkHandshake(app);
    const image = trunkTestEmptyImage(2);
    for (const record of image.records) expect(app.dispatchOutbound(cap, withoutS(record)).ok).toBe(true);
    const activation = trunkTestActive(image, 1);
    expect(app.dispatchInbound(app.transport(), { ...activation, t: 'state.applied' }).ok).toBe(true);
    const before = app.snapshot();
    revision = 2;
    expect(app.dispatchOutbound(cap, withoutS(activation))).toEqual({ ok: false, code: 'authority-revision-changed' });
    expect(app.snapshot()).toEqual(before);
    const replacement = buildTrunkAuthorityImage({
      syncGeneration: 2, stateRevision: revision, firstS: cap.peek(), revocations: [], grants: [],
    });
    if (!replacement.ok) throw new Error(replacement.code);
    for (const record of replacement.records) expect(app.dispatchOutbound(cap, withoutS(record)).ok).toBe(true);
    expect(app.deadlineAt()).toBe(before.activationDeadlineAt);
    const fresh = trunkTestActive(replacement, 2);
    expect(app.dispatchInbound(app.transport(), { ...fresh, t: 'state.applied' }).ok).toBe(true);
    expect(app.dispatchOutbound(cap, withoutS(fresh)).ok).toBe(true);
    expect(app.phase()).toBe('ACTIVE');
  });

  it('uses the frozen ready direction and locally terminates on an outbound closure', () => {
    const app = owner('app');
    const cap = outboundCapFor(app);
    expect(app.dispatchOutbound(cap, { v: 1, t: 'bye', ch: 0 })).toMatchObject({ ok: true, s: 0 });
    expect(app.termination()).toEqual({ code: 'bye', preAdmission: false });
    expect(app.admittedOutbound()[0]).toMatchObject({ t: 'bye', s: 0 });
    expect(trunkOutboundVerdict('ready', 'app', 'HANDSHAKING')).toEqual({ ok: true });
  });

  it('keeps an admitted image after a refused outbound end', () => {
    const app = owner('app');
    const cap = outboundCapFor(app);
    expect(app.dispatchOutbound(cap, withoutS(trunkTestHello(0))).ok).toBe(true);
    finishTrunkHandshake(app);
    const [begin, end] = trunkTestEmptyImage(2).records;
    expect(app.dispatchOutbound(cap, withoutS(begin!)).ok).toBe(true);
    const before = app.snapshot();
    expect(app.dispatchOutbound(cap, { ...withoutS(end!), imageSha256: '0'.repeat(64) }).ok).toBe(false);
    expect(app.snapshot()).toEqual(before);
    expect(app.dispatchOutbound(cap, withoutS(end!)).ok).toBe(true);
  });

  it('requires the app verifier to admit auth before ready', () => {
    const app = createTrunkTestLink({
      attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: ['node-1'], role: 'app',
      verifyAuth: () => ({ ok: false, code: 'auth-bad-signature' }),
    });
    const cap = outboundCapFor(app);
    expect(app.dispatchOutbound(cap, withoutS(trunkTestHello(0))).ok).toBe(true);
    expect(app.dispatchInbound(app.transport(), trunkTestAuth())).toMatchObject({
      ok: false, code: 'auth-bad-signature', observed: true, terminated: true,
    });
    expect(app.dispatchOutbound(cap, withoutS(trunkTestReady(1))).ok).toBe(false);
    expect(app.snapshot().sequences).toEqual({ 'app-to-node': 1, 'node-to-app': 1 });
  });

  it('observes the pre-ready enrolment refusal before it closes the generation', () => {
    const node = owner('node');
    const result = node.dispatchInbound(node.transport(), {
      v: 1, t: 'err', ch: 0, s: 0, code: 'enrolment-refresh-expired', retryable: false,
    });
    expect(result).toEqual({
      ok: false, code: 'enrolment-refresh-expired', observed: true, terminated: true, preAdmission: false,
    });
    expect(node.snapshot().sequences['app-to-node']).toBe(1);
  });

  it('rearms automatic expiry on an attempt restart at the original deadline', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const node = owner('node');
      const transport = node.transport();
      expect(node.dispatchInbound(transport, trunkTestHello(0)).ok).toBe(true);

      finishTrunkHandshake(node);
      expect(node.dispatchInbound(transport, trunkTestEmptyImage(2).records[0]).ok).toBe(true);
      vi.advanceTimersByTime(4_000);
      const begin = trunkTestEmptyImage(3).records[0]!;
      expect(node.dispatchInbound(transport, { ...begin, syncGeneration: 2 }).ok).toBe(true);
      vi.advanceTimersByTime(10_999);
      expect(node.phase()).toBe('INITIAL_SYNC');
      vi.advanceTimersByTime(1);
      expect(node.termination()?.code).toBe('sync-state-invalid');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('round 2 emission integrity', () => {
  it('preserves lifecycle and sequence when serialization fails', () => {
    const app = owner('app');
    const before = app.snapshot();
    const versions = ['trunk/1'];
    Object.defineProperty(versions, 'toJSON', {
      value() { throw new Error('serialization failure'); },
    });
    const badHello = { ...withoutS(trunkTestHello(0)), protocolVersions: versions };
    expect(app.dispatchOutbound(outboundCapFor(app), badHello).ok).toBe(false);
    expect(app.snapshot()).toEqual(before);
    expect(app.admittedOutbound()).toEqual([]);
  });

  it('does not reenter the clock when its callback reads an open predicate', () => {
    let armed = false;
    let reads = 0;
    const link = owner('node', { now: () => {
      if (armed && ++reads === 1) cap.assertOpen();
      return 0;
    } });
    const cap = outboundCapFor(link);
    activateTrunkLink(link);
    armed = true;
    expect(link.dispatchOutbound(cap, ping).ok).toBe(true);
    expect(reads).toBe(1);
  });

  it('refuses inherited schema keys without an observation', () => {
    expect(validateTrunkEnvelope({ v: 1, t: 'constructor', ch: 0, s: 0 }))
      .toEqual({ ok: false, code: 'trunk_schema_unknown_type', field: 't' });
  });

  it('only settles delivery at the queue head and aborts after a failed write', () => {
    const app = owner('app');
    const transport = app.transport();
    const cap = outboundCapFor(app);
    expect(app.dispatchOutbound(cap, ping).ok).toBe(true);
    expect(app.dispatchOutbound(cap, ping).ok).toBe(true);
    const [first, second] = app.admittedOutbound();
    const settle = Reflect.get(app, 'settleOutbound');
    expect(settle(transport, second, true)).toBe(false);
    expect(settle(transport, first, true)).toBe(true);
    expect(app.admittedOutbound()).toEqual([second]);
    expect(settle(transport, second, false)).toBe(true);
    expect(app.termination()?.code).toBe('outbound-delivery-failed');
    expect(app.admittedOutbound()).toEqual([]);
    expect(app.snapshot().sequences['app-to-node']).toBe(2);
  });

  it('admits only one unsent authority page and preserves the next slot under backpressure', () => {
    const app = owner('app');
    const cap = outboundCapFor(app);
    expect(app.dispatchOutbound(cap, withoutS(trunkTestHello(0))).ok).toBe(true);
    finishTrunkHandshake(app);
    const image = buildTrunkAuthorityImage({
      syncGeneration: 1, stateRevision: 1, firstS: cap.peek(), grants: [],
      revocations: Array.from({ length: 17 }, (_, index) => ({
        instanceId: `instance-${String(index).padStart(2, '0')}`,
        revokedBy: 'tenant-admin' as const,
        revokedAt: '2026-12-11T00:00:00.000Z',
      })),
    });
    if (!image.ok) throw new Error(image.code);
    const [begin, first, second, end] = image.records;
    expect(app.dispatchOutbound(cap, withoutS(begin!)).ok).toBe(true);
    expect(app.dispatchOutbound(cap, withoutS(first!)).ok).toBe(true);
    const before = cap.peek();
    expect(app.dispatchOutbound(cap, withoutS(second!))).toEqual({ ok: false, code: 'outbound-queue-full' });
    expect(cap.peek()).toBe(before);
    for (const record of app.admittedOutbound()) expect(app.settleOutbound(app.transport(), record, true)).toBe(true);
    expect(app.dispatchOutbound(cap, withoutS(second!))).toMatchObject({ ok: true, s: before });
    expect(app.dispatchOutbound(cap, withoutS(end!)).ok).toBe(true);
  });

  it('keeps the next credit ordinal available after dispatcher refusal', () => {
    const node = owner('node');
    activateTrunkLink(node);
    const lane = createTrunkCreditLane({
      hopId: 'trunk-1', ch: 1, direction: 'node-to-app', attachmentKey: 'scope', link: node,
    });
    lane.push('node-1', { ...delta, unexpected: true });
    const before = node.snapshot().sequences;
    expect(lane.pull()).toBeNull();
    expect(lane.pullRefusal()).toEqual({ code: 'invalid_record' });
    expect(node.snapshot().sequences).toEqual(before);
    lane.push('node-1', delta);
    expect(lane.pull()).toMatchObject({ catSeq: 1, s: before['node-to-app'] });
  });

  it('allows catalogue ingress and credited output during a live refresh', () => {
    const app = owner('app');
    const node = owner('node');
    activateTrunkApp(app);
    activateTrunkLink(node);
    const receiver = createTrunkCatalogueStaging({ attachment: TRUNK_TEST_ATTACHMENT, link: app });
    expect(() => receiver.reset()).toThrow(TypeError);
    const cap = outboundCapFor(app);
    const refresh = buildTrunkAuthorityImage({
      syncGeneration: 2, stateRevision: 2, firstS: cap.peek(), revocations: [], grants: [],
    });
    if (!refresh.ok) throw new Error(refresh.code);
    expect(app.dispatchOutbound(cap, withoutS(refresh.records[0]!)).ok).toBe(true);
    expect(node.dispatchInbound(node.transport(), refresh.records[0]!).ok).toBe(true);
    expect(app.phase()).toBe('REFRESHING');
    expect(node.phase()).toBe('REFRESHING');

    const snapshot = buildTrunkCatalogueSnapshot({ nodeId: 'node-1', snapId: 'first', rows: [], catSeq: 1, s: 2 });
    if (!snapshot.ok) throw new Error(snapshot.code);
    const lane = createTrunkCreditLane({
      hopId: 'trunk-1', ch: 1, direction: 'node-to-app', attachmentKey: 'scope', link: node,
    });
    for (const record of snapshot.records) {
      lane.push('node-1', record);
      const outbound = lane.pull();
      if (outbound === null) throw new Error('expected credited catalogue output during refresh');
      expect(receiver.stage(outbound.record)).toEqual({ ok: true });
    }
    expect(receiver.slice('node-1')).toMatchObject({ snapId: 'first', rows: [] });
    expect(app.snapshot().sequences['node-to-app']).toBe(2 + snapshot.records.length);
  });
});

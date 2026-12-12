// RM-C rebuild Lot B — the lifecycle matrix and the single operational entry
// (DESIGN-state-model.md §2.1–§2.3, §3.1–§3.3; SPEC_EVOL_REMOTE_FASTLANE.md
// §7.1, §7.2, §7.5). The matrix decides, per record type × endpoint role ×
// phase, whether a record may cross; the owner dispatcher observes `s`
// exactly once for every complete current record and never twice, whatever
// the verdict; the activation deadline is checked at its exact boundary and
// a repeated authority change never extends it.
import { describe, expect, it } from 'vitest';
import { trunkInboundVerdict, trunkOutboundVerdict } from '../../src/trunk/lifecycle.js';
import {
  createTrunkLinkOwner,
  type TrunkLinkOwner,
  type TrunkLinkRole,
} from '../../src/trunk/link.js';
import { buildTrunkAuthorityImage } from '../../src/trunk/state-sync.js';
import {
  TRUNK_TEST_ATTACHMENT,
  TRUNK_TEST_SERVER_TIME,
  activateTrunkLink,
  trunkTestHello,
  trunkTestReady,
  withoutS,
} from './link-testkit.js';

const DEADLINE_MS = 15_000;

const openLink = (role: TrunkLinkRole = 'node', now?: () => number): TrunkLinkOwner =>
  createTrunkLinkOwner({
    attachment: TRUNK_TEST_ATTACHMENT,
    authorizedNodes: ['node-1'],
    role,
    ...(now === undefined ? {} : { now }),
  });

const clock = (start = 0) => {
  const state = { t: start };
  return {
    now: () => state.t,
    at: (t: number) => { state.t = t; },
  };
};

const image = (firstS: number, syncGeneration = 1) => {
  const built = buildTrunkAuthorityImage({
    syncGeneration,
    stateRevision: syncGeneration,
    revocations: [],
    grants: [],
    firstS,
  });
  if (!built.ok) throw new Error(`expected image to build: ${built.code}`);
  return built;
};

const activeRecord = (built: ReturnType<typeof image>, s: number) => {
  const head = built.records[0];
  return {
    v: 1,
    t: 'state.active',
    ch: 0,
    s,
    syncGeneration: head?.syncGeneration,
    stateRevision: head?.stateRevision,
    imageSha256: built.imageSha256,
  };
};

describe('trunk lifecycle matrix (Lot B)', () => {
  it('admits only the role-appropriate handshake record while handshaking', () => {
    // §7.2: hello is app→node, ready is node→app.
    expect(trunkInboundVerdict('hello', 'node', 'HANDSHAKING')).toEqual({ ok: true });
    expect(trunkInboundVerdict('ready', 'node', 'HANDSHAKING')).toEqual({ ok: false, reason: 'role' });
    expect(trunkInboundVerdict('ready', 'app', 'HANDSHAKING')).toEqual({ ok: true });
    expect(trunkInboundVerdict('hello', 'app', 'HANDSHAKING')).toEqual({ ok: false, reason: 'role' });
    // §7.2: state.active is app→node and state.applied node→app.
    expect(trunkInboundVerdict('state.active', 'app', 'INITIAL_SYNC')).toEqual({ ok: false, reason: 'role' });
    expect(trunkInboundVerdict('state.applied', 'node', 'INITIAL_SYNC')).toEqual({ ok: false, reason: 'role' });
    expect(trunkInboundVerdict('state.active', 'node', 'INITIAL_SYNC')).toEqual({ ok: true });
    expect(trunkInboundVerdict('state.applied', 'app', 'INITIAL_SYNC')).toEqual({ ok: true });
  });

  it('admits a handshake record only in the handshaking phase', () => {
    expect(trunkInboundVerdict('hello', 'node', 'INITIAL_SYNC')).toEqual({ ok: false, reason: 'phase' });
    expect(trunkInboundVerdict('ready', 'app', 'ACTIVE')).toEqual({ ok: false, reason: 'phase' });
  });

  it('closes sync records outside a synchronization phase', () => {
    for (const type of ['state.begin', 'state.part', 'state.end']) {
      expect(trunkInboundVerdict(type, 'node', 'HANDSHAKING')).toEqual({ ok: false, reason: 'phase' });
      expect(trunkInboundVerdict(type, 'node', 'INITIAL_SYNC')).toEqual({ ok: true });
      // §2.2: an authority change in ACTIVE re-opens synchronization.
      expect(trunkInboundVerdict(type, 'node', 'ACTIVE')).toEqual({ ok: true });
      expect(trunkInboundVerdict(type, 'node', 'REFRESHING')).toEqual({ ok: true });
      expect(trunkInboundVerdict(type, 'node', 'TERMINATED')).toEqual({ ok: false, reason: 'phase' });
    }
    expect(trunkInboundVerdict('state.active', 'node', 'ACTIVE')).toEqual({ ok: false, reason: 'phase' });
    expect(trunkInboundVerdict('state.active', 'node', 'REFRESHING')).toEqual({ ok: true });
  });

  it('keeps operational families closed until the link is operational', () => {
    const operational = ['cat.delta', 'cat.snapshot.begin', 'term.out', 'term.opened', 'credit.update', 'instance.bind'];
    // §7.2 per-family direction (F8): node→app families inbound to the node
    // role are role refusals in every live phase, never class admissions.
    const nodeOriginated = new Set(['cat.delta', 'term.out', 'term.opened', 'instance.bind']);
    for (const type of operational) {
      const nodeInbound = (phase: 'HANDSHAKING' | 'INITIAL_SYNC' | 'ACTIVE' | 'REFRESHING') =>
        (nodeOriginated.has(type)
          ? { ok: false, reason: 'role' }
          : (phase === 'ACTIVE' || phase === 'REFRESHING' ? { ok: true } : { ok: false, reason: 'phase' }));
      expect(trunkInboundVerdict(type, 'node', 'HANDSHAKING')).toEqual(nodeInbound('HANDSHAKING'));
      expect(trunkInboundVerdict(type, 'node', 'INITIAL_SYNC')).toEqual(nodeInbound('INITIAL_SYNC'));
      expect(trunkInboundVerdict(type, 'app', 'INITIAL_SYNC')).toEqual({ ok: false, reason: 'phase' });
      // §2.1: refresh fences propagation but not established operational traffic.
      expect(trunkInboundVerdict(type, 'node', 'ACTIVE')).toEqual(nodeInbound('ACTIVE'));
      expect(trunkInboundVerdict(type, 'node', 'REFRESHING')).toEqual(nodeInbound('REFRESHING'));
      expect(trunkInboundVerdict(type, 'node', 'TERMINATED')).toEqual({ ok: false, reason: 'phase' });
    }
    // Directionally correct operational traffic still flows once operational.
    expect(trunkInboundVerdict('cat.delta', 'app', 'ACTIVE')).toEqual({ ok: true });
    expect(trunkInboundVerdict('term.open', 'node', 'ACTIVE')).toEqual({ ok: true });
    expect(trunkInboundVerdict('term.open', 'app', 'ACTIVE')).toEqual({ ok: false, reason: 'role' });
  });

  it('permits maintenance and closure in every live phase and none after termination', () => {
    for (const type of ['ping', 'pong', 'revoked', 'superseded', 'kill', 'bye', 'err']) {
      for (const phase of ['HANDSHAKING', 'INITIAL_SYNC', 'ACTIVE', 'REFRESHING'] as const) {
        expect(trunkInboundVerdict(type, 'node', phase)).toEqual({ ok: true });
      }
      expect(trunkInboundVerdict(type, 'node', 'TERMINATED')).toEqual({ ok: false, reason: 'phase' });
    }
    // §7.2: enrol.lifecycle is the node's notice to the app, never inbound there.
    expect(trunkInboundVerdict('enrol.lifecycle', 'app', 'ACTIVE')).toEqual({ ok: true });
    expect(trunkInboundVerdict('enrol.lifecycle', 'node', 'ACTIVE')).toEqual({ ok: false, reason: 'role' });
  });

  it('applies the same matrix to outbound candidates before any allocation', () => {
    // A node never allocates app→node, an app never allocates node→app.
    expect(trunkOutboundVerdict('hello', 'node', 'HANDSHAKING')).toEqual({ ok: false, reason: 'role' });
    expect(trunkOutboundVerdict('hello', 'app', 'HANDSHAKING')).toEqual({ ok: true });
    expect(trunkOutboundVerdict('state.active', 'node', 'INITIAL_SYNC')).toEqual({ ok: false, reason: 'role' });
    expect(trunkOutboundVerdict('state.active', 'app', 'INITIAL_SYNC')).toEqual({ ok: true });
    expect(trunkOutboundVerdict('state.active', 'app', 'HANDSHAKING')).toEqual({ ok: false, reason: 'phase' });
    expect(trunkOutboundVerdict('cat.delta', 'app', 'INITIAL_SYNC')).toEqual({ ok: false, reason: 'role' });
    expect(trunkOutboundVerdict('cat.delta', 'app', 'ACTIVE')).toEqual({ ok: false, reason: 'role' });
    // §7.2 (F8): per-family direction lives in the matrix; binding and
    // domain rules stay with the catalogue/terminal/credit owners.
    expect(trunkOutboundVerdict('cat.delta', 'node', 'ACTIVE')).toEqual({ ok: true });
    expect(trunkOutboundVerdict('term.open', 'app', 'ACTIVE')).toEqual({ ok: true });
    expect(trunkOutboundVerdict('term.open', 'node', 'ACTIVE')).toEqual({ ok: false, reason: 'role' });
  });
});

describe('trunk activation deadline (Lot B)', () => {
  // §7.2 node side: hello is received, ready is emitted through the outbound
  // entry, and readiness starts the 15 s activation deadline.
  const startNode = (link: TrunkLinkOwner) => {
    const transport = link.transport();
    expect(link.dispatchInbound(transport, trunkTestHello(0)).ok).toBe(true);
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(trunkTestReady(0, link.generation()))).ok).toBe(true);
    return transport;
  };

  it('activates immediately before the deadline', () => {
    const clocked = clock();
    const link = openLink('node', clocked.now);
    const transport = startNode(link);
    expect(link.deadlineAt()).toBe(DEADLINE_MS);
    clocked.at(DEADLINE_MS - 1);
    const built = image(1);
    for (const record of built.records) expect(link.dispatchInbound(transport, record).ok).toBe(true);
    expect(link.dispatchInbound(transport, activeRecord(built, 3)).ok).toBe(true);
    expect(link.phase()).toBe('ACTIVE');
  });

  it('refuses activation exactly at the deadline, without waiting for a timer', () => {
    const clocked = clock();
    const link = openLink('node', clocked.now);
    const transport = startNode(link);
    clocked.at(DEADLINE_MS);
    const built = image(1);
    const first = link.dispatchInbound(transport, built.records[0] as Record<string, unknown>);
    expect(first).toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
    expect(link.phase()).toBe('TERMINATED');
  });

  it('refuses activation after the deadline', () => {
    const clocked = clock();
    const link = openLink('node', clocked.now);
    const transport = startNode(link);
    clocked.at(DEADLINE_MS + 1);
    expect(link.dispatchInbound(transport, image(1).records[0] as Record<string, unknown>))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
  });

  it('never extends the deadline on a repeated authority change', () => {
    const clocked = clock();
    const link = openLink('node', clocked.now);
    const transport = startNode(link);
    clocked.at(5_000);
    const restart = image(1, 2);
    expect(link.dispatchInbound(transport, restart.records[0] as Record<string, unknown>).ok).toBe(true);
    expect(link.deadlineAt()).toBe(DEADLINE_MS);
    clocked.at(DEADLINE_MS - 1);
    expect(link.dispatchInbound(transport, image(2, 3).records[0] as Record<string, unknown>).ok).toBe(true);
    expect(link.deadlineAt()).toBe(DEADLINE_MS);
    clocked.at(DEADLINE_MS);
    expect(link.dispatchInbound(transport, image(3, 4).records[0] as Record<string, unknown>))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', terminated: true });
  });
});

describe('trunk dispatcher observation (Lot B)', () => {
  it('observes exactly once a record refused behind the closed gate', () => {
    const link = openLink();
    const transport = link.transport();
    expect(link.dispatchInbound(transport, trunkTestHello(0)).ok).toBe(true);
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(trunkTestReady(0, 1))).ok).toBe(true);
    const delta = { v: 1, t: 'cat.delta', ch: 1, catSeq: 1, nodeId: 'node-1', upserts: [], removes: [] };
    expect(link.dispatchInbound(transport, { ...delta, s: 1 }))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
    expect(link.snapshot().sequences['app-to-node']).toBe(2);
  });

  it('ignores a stale transport without observing its sequence', () => {
    const link = openLink();
    const stale = link.transport();
    link.beginGeneration(2, link.lifecycleToken());
    const current = link.transport();
    expect(link.dispatchInbound(current, trunkTestHello(0)).ok).toBe(true);
    expect(link.dispatchInbound(stale, { ...trunkTestHello(0), s: 5 }))
      .toMatchObject({ ok: false, code: 'stale-transport', observed: false, terminated: false });
    expect(link.snapshot().sequences['app-to-node']).toBe(1);
  });

  it('refuses an unauthorized operational family on an active link without closing it', () => {
    const link = openLink();
    const transport = link.transport();
    activateTrunkLink(link);
    const before = link.snapshot().sequences['app-to-node'];
    const delta = { v: 1, t: 'cat.delta', ch: 1, catSeq: 1, nodeId: 'node-1', upserts: [], removes: [] };
    expect(link.dispatchInbound(transport, { ...delta, s: before }))
      .toMatchObject({ ok: false, code: 'record-not-admitted', observed: true, terminated: false });
    expect(link.snapshot().sequences['app-to-node']).toBe(before + 1);
    expect(link.assertActive()).toEqual({ ok: true });
  });

  it('terminates a generation whose previous activation predicate was open', () => {
    const link = openLink();
    activateTrunkLink(link);
    expect(link.assertActive()).toEqual({ ok: true });
    link.terminate('link-sequence', { lifecycleToken: link.lifecycleToken() });
    expect(link.termination()).toEqual({ code: 'link-sequence', preAdmission: false });
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.dispatchInbound(link.transport(), trunkTestHello(9)))
      .toMatchObject({ ok: false, code: 'link-terminated', observed: false, terminated: true });
  });
});

describe('trunk authority refresh (Lot B)', () => {
  it('preserves unrelated channels and counters across a refresh', () => {
    const clocked = clock();
    const link = openLink('node', clocked.now);
    const transport = link.transport();
    activateTrunkLink(link);
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TRUNK_TEST_ATTACHMENT, sid: 's-1', nodeId: 'node-1' }).ok).toBe(true);
    const before = link.snapshot().sequences;
    expect(before).toEqual({ 'node-to-app': 2, 'app-to-node': 4 });

    // §2.2: an authority change in ACTIVE re-opens synchronization.
    clocked.at(1_000);
    const refreshed = image(4, 2);
    expect(link.dispatchInbound(transport, refreshed.records[0] as Record<string, unknown>).ok).toBe(true);
    expect(link.phase()).toBe('REFRESHING');
    expect(link.deadlineAt()).toBe(1_000 + DEADLINE_MS);
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.bindingForSid('s-1')).not.toBeNull();
    expect(link.snapshot().sequences).toEqual({ 'node-to-app': 2, 'app-to-node': 5 });

    for (const record of refreshed.records.slice(1)) {
      expect(link.dispatchInbound(transport, record).ok).toBe(true);
    }
    expect(link.dispatchInbound(transport, activeRecord(refreshed, 6)).ok).toBe(true);
    expect(link.phase()).toBe('ACTIVE');
    expect(link.deadlineAt()).toBeNull();
    // I6: the refresh never reset connection sequencing or terminal bindings;
    // the only new outbound slot is the node's second state.applied ack.
    expect(link.bindingForSid('s-1')).not.toBeNull();
    expect(link.snapshot().sequences).toEqual({ 'node-to-app': 3, 'app-to-node': 7 });
  });

  it('refuses a refresh that misses its own deadline', () => {
    const clocked = clock();
    const link = openLink('node', clocked.now);
    const transport = link.transport();
    activateTrunkLink(link);
    clocked.at(2_000);
    const refreshed = image(4, 2);
    expect(link.dispatchInbound(transport, refreshed.records[0] as Record<string, unknown>).ok).toBe(true);
    clocked.at(2_000 + DEADLINE_MS);
    expect(link.dispatchInbound(transport, refreshed.records[1] as Record<string, unknown>))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
  });
});

describe('trunk app-role activation (Lot B)', () => {
  it('activates the app side through its own outbound synchronization', () => {
    const link = openLink('app');
    const transport = link.transport();
    // §7.2 app side: hello is emitted, ready is received.
    const hello = link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(trunkTestHello(0)));
    if (!hello.ok) throw new Error(`expected hello: ${hello.code}`);
    expect(hello.record.s).toBe(0);
    expect(link.dispatchInbound(transport, trunkTestReady(0)).ok).toBe(true);
    expect(link.phase()).toBe('INITIAL_SYNC');
    // §3.3: a refused local candidate consumes no sequence number.
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { v: 1, t: 'cat.delta', catSeq: 1, nodeId: 'node-1', upserts: [], removes: [] }))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.snapshot().sequences['app-to-node']).toBe(1);

    const built = image(1);
    const begin = link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(built.records[0] as Record<string, unknown>));
    if (!begin.ok) throw new Error(`expected begin: ${begin.code}`);
    expect(begin.record.s).toBe(1);
    for (const record of built.records.slice(1)) {
      expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(record)).ok).toBe(true);
    }
    // §7.2: the node's acknowledgement of the exact staged image arms
    // activation; it does not activate by itself.
    const head = built.records[0] as Record<string, unknown>;
    expect(link.dispatchInbound(transport, {
      v: 1,
      t: 'state.applied',
      ch: 0,
      s: 1,
      syncGeneration: head.syncGeneration,
      stateRevision: head.stateRevision,
      imageSha256: built.imageSha256,
    }).ok).toBe(true);
    expect(link.phase()).toBe('INITIAL_SYNC');
    const active = link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(activeRecord(built, 0)));
    if (!active.ok) throw new Error(`expected state.active: ${active.code}`);
    expect(active.record.s).toBe(3);
    expect(link.phase()).toBe('ACTIVE');
    expect(link.assertActive()).toEqual({ ok: true });
    // App→node carried hello, begin, end and state.active; node→app carried ready and the ack.
    expect(link.snapshot().sequences).toEqual({ 'node-to-app': 2, 'app-to-node': 4 });
  });

  it('refuses an outbound candidate of the peer direction without allocating', () => {
    const link = openLink('app');
    // §7.2: ready is correlated with the completed handshake — the app
    // emits hello before any inbound ready can be admitted.
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(trunkTestHello(0))).ok).toBe(true);
    expect(link.dispatchInbound(link.transport(), trunkTestReady(0)).ok).toBe(true);
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { v: 1, t: 'ready', linkGeneration: 1, serverTime: TRUNK_TEST_SERVER_TIME }))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    // Only the handshake hello consumed an app→node slot; the refused
    // peer-direction candidate allocated nothing.
    expect(link.snapshot().sequences['app-to-node']).toBe(1);
  });
});

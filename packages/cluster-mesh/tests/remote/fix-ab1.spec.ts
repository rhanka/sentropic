// RM-C A/B review closure (REVIEW-ab.md) — RED pins for the fix lots,
// appended lot by lot. Each describe names the finding it closes; the
// scoped tests/remote run is the evidence record (see FIX-AB-1.md).
import { createTrunkTestLink, finishTrunkHandshake, trunkTestAuth, terminalCapFor } from './link-testkit.js';
import { describe, expect, it } from 'vitest';
import { type TrunkLinkOwner } from '../../src/trunk/link.js';
import { buildTrunkAuthorityImage } from '../../src/trunk/state-sync.js';
import { buildTrunkCatalogueSnapshot, createTrunkCatalogueStaging } from '../../src/trunk/catalogue.js';
import { createTrunkCreditLane } from '../../src/trunk/credit.js';
import {
  TRUNK_TEST_ATTACHMENT,
  activateTrunkApp,
  activateTrunkLink,
  trunkTestHello,
  trunkTestReady,
  withoutS,
} from './link-testkit.js';

const clock = (start = 0) => {
  const state = { t: start };
  return {
    now: () => state.t,
    at: (t: number) => { state.t = t; },
  };
};

const openNode = (now?: () => number): TrunkLinkOwner =>
  createTrunkTestLink({
    attachment: TRUNK_TEST_ATTACHMENT,
    authorizedNodes: ['node-1'],
    role: 'node',
    ...(now === undefined ? {} : { now }),
  });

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

describe('review F13 — termination discards incomplete authority staging', () => {
  it('clears the applied authority when the generation terminates', () => {
    const link = openNode();
    activateTrunkLink(link);
    expect(link.snapshot().authorityActive).toBe(true);
    link.terminate('catalogue-cat-seq', { lifecycleToken: link.lifecycleToken() });
    expect(link.snapshot().authorityActive).toBe(false);
  });

  it('discards a partially staged image on termination', () => {
    const link = openNode();
    const transport = link.transport();
    expect(link.dispatchInbound(transport, trunkTestHello(0)).ok).toBe(true);

    finishTrunkHandshake(link);
    expect(link.dispatchInbound(transport, image(2).records[0] as Record<string, unknown>).ok).toBe(true);
    expect(link.snapshot().authorityPending).toBe(true);
    link.terminate('link-sequence', { lifecycleToken: link.lifecycleToken() });
    expect(link.snapshot().authorityActive).toBe(false);
    expect(link.snapshot().authorityPending).toBe(false);
    expect(link.phase()).toBe('TERMINATED');
  });
});

describe('review F5 (predicates) — the refresh-open predicate honors the deadline', () => {
  it('closes assertOpen and bindTerminal at the refresh deadline', () => {
    const clocked = clock();
    const link = openNode(clocked.now);
    const transport = link.transport();
    activateTrunkLink(link);
    clocked.at(1_000);
    expect(link.dispatchInbound(transport, image(5, 2).records[0] as Record<string, unknown>).ok).toBe(true);
    expect(link.phase()).toBe('REFRESHING');
    const capability = link.issueCapability({ purpose: 'lifecycle', direction: 'node-to-app' });
    expect(capability.assertOpen()).toEqual({ ok: true });
    clocked.at(1_000 + 15_000);
    // I4: at the deadline the refresh-open predicate is closed even though
    // no timer callback has run.
    expect(capability.assertOpen()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.bindTerminal(link.issueCapability({ purpose: 'terminal', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { attachment: TRUNK_TEST_ATTACHMENT, sid: 's-1', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
  });
});

const openApp = (now?: () => number): TrunkLinkOwner =>
  createTrunkTestLink({
    attachment: TRUNK_TEST_ATTACHMENT,
    authorizedNodes: ['node-1'],
    role: 'app',
    ...(now === undefined ? {} : { now }),
  });

const appliedRecord = (built: ReturnType<typeof image>, s: number): Record<string, unknown> => {
  const head = built.records[0] as Record<string, unknown>;
  return {
    v: 1,
    t: 'state.applied',
    ch: 0,
    s,
    syncGeneration: head.syncGeneration,
    stateRevision: head.stateRevision,
    imageSha256: built.imageSha256,
  };
};

const activeRecord = (built: ReturnType<typeof image>, s: number): Record<string, unknown> => {
  const head = built.records[0] as Record<string, unknown>;
  return {
    v: 1,
    t: 'state.active',
    ch: 0,
    s,
    syncGeneration: head.syncGeneration,
    stateRevision: head.stateRevision,
    imageSha256: built.imageSha256,
  };
};

/** App hop up to a staged image: hello out, ready in, begin+end out. */
const appStaged = (link: TrunkLinkOwner, built: ReturnType<typeof image>): void => {
  expect(link.dispatchOutbound(link.issueCapability({ purpose: 'lifecycle', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(trunkTestHello(0))).ok).toBe(true);
  finishTrunkHandshake(link);
  for (const record of built.records) {
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'lifecycle', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(record)).ok).toBe(true);
  }
};

describe('review F3 — acknowledgement and activation substates', () => {
  it('refuses state.applied with no staged image and never activates on it', () => {
    const link = openApp();
    const transport = link.transport();
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'lifecycle', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(trunkTestHello(0))).ok).toBe(true);
    finishTrunkHandshake(link);
    expect(link.dispatchInbound(transport, appliedRecord(image(2), 1)))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
    expect(link.phase()).toBe('TERMINATED');
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
  });

  it('keeps the app syncing on the acknowledgement and activates only on state.active', () => {
    const link = openApp();
    const transport = link.transport();
    const built = image(2);
    appStaged(link, built);
    expect(link.dispatchInbound(transport, appliedRecord(built, 1)).ok).toBe(true);
    // §7.2: the acknowledgement alone never opens the gate.
    expect(link.phase()).toBe('INITIAL_SYNC');
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    const active = link.dispatchOutbound(link.issueCapability({ purpose: 'lifecycle', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(activeRecord(built, 0)));
    if (!active.ok) throw new Error(`expected state.active: ${active.code}`);
    expect(active.record.s).toBe(4);
    expect(link.phase()).toBe('ACTIVE');
    expect(link.snapshot().sequences).toEqual({ 'node-to-app': 2, 'app-to-node': 5 });
  });

  it('refuses outbound state.active before the peer acknowledgement, consuming no s', () => {
    const link = openApp();
    const built = image(2);
    appStaged(link, built);
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'lifecycle', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(activeRecord(built, 0))))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.phase()).toBe('INITIAL_SYNC');
    expect(link.snapshot().sequences['app-to-node']).toBe(4);
  });

  it('terminates on an acknowledgement whose image identity does not match', () => {
    const link = openApp();
    const transport = link.transport();
    const built = image(2);
    appStaged(link, built);
    const forged = { ...appliedRecord(built, 1), imageSha256: '0'.repeat(64) };
    expect(link.dispatchInbound(transport, forged))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
    expect(link.phase()).toBe('TERMINATED');
  });

  it('terminates on a duplicate acknowledgement', () => {
    const link = openApp();
    const transport = link.transport();
    const built = image(2);
    appStaged(link, built);
    expect(link.dispatchInbound(transport, appliedRecord(built, 1)).ok).toBe(true);
    expect(link.dispatchInbound(transport, appliedRecord(built, 2)))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
  });
});

describe('review F4 — ready correlation and closure transitions', () => {
  it('refuses outbound ready before proof of the current handshake', () => {
    const link = openApp();
    const cap = outboundCap(link);
    const ready = withoutS(trunkTestReady(1));
    expect(link.dispatchOutbound(cap, ready)).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.snapshot().sequences['app-to-node']).toBe(0);
    expect(link.dispatchOutbound(cap, withoutS(trunkTestHello(0))).ok).toBe(true);
    expect(link.dispatchOutbound(cap, ready)).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.snapshot().sequences['app-to-node']).toBe(1);
    expect(link.phase()).toBe('HANDSHAKING');
  });

  it('terminates on inbound ready before hello and auth', () => {
    const link = openNode();
    expect(link.dispatchInbound(link.transport(), trunkTestReady(0)))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
    expect(link.phase()).toBe('TERMINATED');
  });

  it('refuses ready records whose linkGeneration is not the current generation', () => {
    const app = openApp();
    const cap = outboundCap(app);
    expect(app.dispatchOutbound(cap, withoutS(trunkTestHello(0))).ok).toBe(true);
    expect(app.dispatchInbound(app.transport(), trunkTestAuth()).ok).toBe(true);
    expect(app.dispatchOutbound(cap, withoutS(trunkTestReady(1, 99))))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(app.snapshot().sequences['app-to-node']).toBe(1);

    const node = openNode();
    expect(node.dispatchInbound(node.transport(), trunkTestHello(0)).ok).toBe(true);
    expect(node.dispatchOutbound(outboundCap(node), withoutS(trunkTestAuth())).ok).toBe(true);
    expect(node.dispatchInbound(node.transport(), trunkTestReady(1, 99)))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
  });

  it('terminates the generation on each inbound closure record', () => {
    const closures: Array<{ t: string; extra: Record<string, unknown> }> = [
      { t: 'revoked', extra: { reason: 'revoked' } },
      { t: 'superseded', extra: {} },
      { t: 'kill', extra: {} },
      { t: 'bye', extra: {} },
    ];
    for (const closure of closures) {
      const link = openNode();
      activateTrunkLink(link);
      const s = link.snapshot().sequences['app-to-node'];
      expect(link.dispatchInbound(link.transport(), { v: 1, t: closure.t, ch: 0, s, ...closure.extra }))
        .toMatchObject({ ok: false, code: closure.t, observed: true, terminated: true });
      expect(link.phase()).toBe('TERMINATED');
      expect(link.termination()).toEqual({ code: closure.t, preAdmission: false });
    }
  });

  it('terminates on hard-expired but keeps the link open on expiry-warning', () => {
    const warned = openNode();
    activateTrunkLink(warned);
    const warnS = warned.snapshot().sequences['app-to-node'];
    expect(warned.dispatchInbound(warned.transport(), {
      v: 1, t: 'enrol.lifecycle', ch: 0, s: warnS,
      kind: 'expiry-warning', hardExpiresAt: '2027-03-11T00:00:00.000Z', daysRemaining: 14,
    })).toMatchObject({ ok: true });
    expect(warned.phase()).toBe('ACTIVE');

    const expiredLink = openNode();
    activateTrunkLink(expiredLink);
    const expiredS = expiredLink.snapshot().sequences['app-to-node'];
    expect(expiredLink.dispatchInbound(expiredLink.transport(), {
      v: 1, t: 'enrol.lifecycle', ch: 0, s: expiredS,
      kind: 'hard-expired', hardExpiresAt: '2026-12-11T00:00:00.000Z',
    })).toMatchObject({ ok: false, code: 'hard-expired', observed: true, terminated: true });
    expect(expiredLink.termination()).toEqual({ code: 'hard-expired', preAdmission: false });
  });
});

describe('review F6/F7 — monotonic syncGeneration and atomic begin', () => {
  it('refuses a duplicate outbound begin without discarding the staged attempt', () => {
    const link = openApp();
    const built = image(1);
    const transport = link.transport();
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(trunkTestHello(0))).ok).toBe(true);
    expect(link.dispatchInbound(transport, trunkTestReady(0)).ok).toBe(true);
    const begin = built.records[0] as Record<string, unknown>;
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(begin)).ok).toBe(true);
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(begin))).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.syncGeneration()).toBe(1);
    // The admitted attempt is still staged: its end completes admission.
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(built.records[1] as Record<string, unknown>)).ok).toBe(true);
  });

  it('terminates on a duplicate inbound begin instead of restaging it', () => {
    const link = openNode();
    const transport = link.transport();
    expect(link.dispatchInbound(transport, trunkTestHello(0)).ok).toBe(true);
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(trunkTestReady(0, 1))).ok).toBe(true);
    const begin = image(1).records[0] as Record<string, unknown>;
    expect(link.dispatchInbound(transport, begin).ok).toBe(true);
    expect(link.dispatchInbound(transport, { ...begin, s: 2 }))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
  });

  it('terminates on a lower-generation inbound restart', () => {
    const link = openNode();
    const transport = link.transport();
    expect(link.dispatchInbound(transport, trunkTestHello(0)).ok).toBe(true);
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(trunkTestReady(0, 1))).ok).toBe(true);
    expect(link.dispatchInbound(transport, image(1, 2).records[0] as Record<string, unknown>).ok).toBe(true);
    expect(link.dispatchInbound(transport, image(2, 1).records[0] as Record<string, unknown>))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
  });

  it('leaves an ACTIVE link untouched when an outbound begin is refused', () => {
    const link = openApp();
    activateTrunkApp(link);
    const before = link.snapshot();
    const badBegin: Record<string, unknown> = {
      ...(image(4, 2).records[0] as Record<string, unknown>),
      partCount: 5,
    };
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(badBegin))).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.phase()).toBe('ACTIVE');
    expect(link.deadlineAt()).toBeNull();
    expect(link.syncGeneration()).toBe(1);
    expect(link.snapshot().sequences).toEqual(before.sequences);
  });
});

describe('review F10 — envelope admission precedes observation, domain validation follows', () => {
  it('observes a domain-invalid record with a trustworthy envelope before refusing it', () => {
    // App hop: cat.delta is directionally correct here, so the lifecycle
    // verdict admits it and domain validation decides after observation.
    const link = openApp();
    activateTrunkApp(link);
    const s = link.snapshot().sequences['node-to-app'];
    // cat.delta without nodeId: envelope { v, t, ch, s } is trustworthy,
    // the domain payload is not (§3.2 observation semantics).
    expect(link.dispatchInbound(link.transport(), {
      v: 1, t: 'cat.delta', ch: 1, s, catSeq: 1, upserts: [], removes: [],
    })).toMatchObject({
      ok: false, code: 'trunk_schema_missing_field', observed: true, terminated: true, preAdmission: false,
    });
    expect(link.snapshot().sequences['node-to-app']).toBe(s + 1);
  });

  it('observes a bad-field maintenance record before terminating on it', () => {
    const link = openNode();
    expect(link.dispatchInbound(link.transport(), { v: 1, t: 'ping', ch: 0, s: 0, probeId: 'bad' }))
      .toMatchObject({
        ok: false, code: 'trunk_schema_bad_field', observed: true, terminated: true, preAdmission: false,
      });
    expect(link.snapshot().sequences['app-to-node']).toBe(1);
  });

  it('never observes wire data without a trustworthy envelope', () => {
    const badVersion = openNode();
    expect(badVersion.dispatchInbound(badVersion.transport(), { v: 2, t: 'ping', ch: 0, s: 0 }))
      .toMatchObject({
        ok: false, code: 'trunk_schema_bad_version', observed: false, terminated: true, preAdmission: true,
      });
    expect(badVersion.snapshot().sequences['app-to-node']).toBe(0);

    const unknown = openNode();
    expect(unknown.dispatchInbound(unknown.transport(), { v: 1, t: 'bogus', ch: 0, s: 0 }))
      .toMatchObject({
        ok: false, code: 'trunk_schema_unknown_type', observed: false, terminated: true, preAdmission: true,
      });

    const missingS = openNode();
    expect(missingS.dispatchInbound(missingS.transport(), { v: 1, t: 'ping', ch: 0 }))
      .toMatchObject({ ok: false, observed: false, terminated: true, preAdmission: true });
    expect(missingS.snapshot().sequences['app-to-node']).toBe(0);
  });
});

describe('review F9 — transactional outbound admission', () => {
  it('deep-freezes admitted records including nested payloads', () => {
    const link = createTrunkLinkOwner({
      attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: ['node-1'], role: 'app',
    });
    const transport = link.transport();
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(trunkTestHello(0))).ok).toBe(true);
    expect(link.dispatchInbound(transport, trunkTestReady(0)).ok).toBe(true);
    const built = buildTrunkAuthorityImage({
      syncGeneration: 1,
      stateRevision: 1,
      revocations: [{ instanceId: 'inst-1', revokedAt: '2026-12-11T00:00:00.000Z', revokedBy: 'tenant-admin' }],
      grants: [],
      firstS: 1,
    });
    if (!built.ok) throw new Error(`expected image: ${built.code}`);
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(built.records[0] as Record<string, unknown>)).ok).toBe(true);
    const part = link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(built.records[1] as Record<string, unknown>));
    if (!part.ok) throw new Error(`expected part: ${part.code}`);
    const entries = part.record.entries as Array<Record<string, unknown>>;
    expect(Object.isFrozen(entries)).toBe(true);
    expect(Object.isFrozen(entries[0])).toBe(true);
    expect(() => { entries[0]!.instanceId = 'attacker'; }).toThrow(TypeError);
    expect(entries[0]!.instanceId).toBe('inst-1');
  });

  it('admits generated acknowledgements and records every outbound record in order', () => {
    const node = openNode();
    activateTrunkLink(node);
    expect(node.admittedOutbound().map((record) => record.t)).toEqual(['ready', 'state.applied']);
    expect(node.admittedOutbound().map((record) => record.s)).toEqual([0, 1]);
    expect(Object.isFrozen(node.admittedOutbound())).toBe(true);
    expect(() => { (node.admittedOutbound() as Record<string, unknown>[]).pop(); }).toThrow(TypeError);
    expect(node.admittedOutbound()).toHaveLength(2);

    const app = openApp();
    activateTrunkApp(app);
    expect(app.admittedOutbound().map((record) => record.t))
      .toEqual(['hello', 'state.begin', 'state.end', 'state.active']);
    expect(app.admittedOutbound().map((record) => record.s)).toEqual([0, 1, 2, 3]);
  });

  it('appends nothing and consumes no s when an outbound candidate is refused', () => {
    const link = openApp();
    const transport = link.transport();
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(trunkTestHello(0))).ok).toBe(true);
    expect(link.dispatchInbound(transport, trunkTestReady(0)).ok).toBe(true);
    const admittedBefore = link.admittedOutbound().length;
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), {
      v: 1, t: 'cat.delta', ch: 1, catSeq: 1, nodeId: 'node-1', upserts: [], removes: [],
    })).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.admittedOutbound()).toHaveLength(admittedBefore);
    expect(link.snapshot().sequences['app-to-node']).toBe(1);
  });
});

describe('review F5 (outbound) — deadline enforcement and fenced expiration', () => {
  it('refuses and terminates outbound activation at the deadline', () => {
    const clocked = clock();
    const link = openApp(clocked.now);
    const transport = link.transport();
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(trunkTestHello(0))).ok).toBe(true);
    expect(link.dispatchInbound(transport, trunkTestReady(0)).ok).toBe(true);
    clocked.at(15_000);
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(image(1).records[0] as Record<string, unknown>)))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.phase()).toBe('TERMINATED');
    expect(link.snapshot().authorityActive).toBe(false);
    expect(link.snapshot().sequences['app-to-node']).toBe(1);
  });

  it('refuses outbound maintenance past the refresh deadline', () => {
    const clocked = clock();
    const link = openNode(clocked.now);
    const transport = link.transport();
    activateTrunkLink(link);
    clocked.at(1_000);
    expect(link.dispatchInbound(transport, image(4, 2).records[0] as Record<string, unknown>).ok).toBe(true);
    clocked.at(16_000);
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), { v: 1, t: 'ping', ch: 0 })).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.phase()).toBe('TERMINATED');
  });

  it('expires only for the exact generation and sync-attempt tokens', () => {
    const clocked = clock();
    const link = openNode(clocked.now);
    const transport = link.transport();
    expect(link.dispatchInbound(transport, trunkTestHello(0)).ok).toBe(true);
    expect(link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(trunkTestReady(0, 1))).ok).toBe(true);
    clocked.at(20_000);
    expect(link.expireIfDue({ generation: 99, syncGeneration: 1 })).toBe(false);
    expect(link.phase()).toBe('INITIAL_SYNC');
    expect(link.expireIfDue({ generation: 1, syncGeneration: 99 })).toBe(false);
    expect(link.phase()).toBe('INITIAL_SYNC');
    expect(link.expireIfDue({ generation: 1, syncGeneration: 1 })).toBe(true);
    expect(link.phase()).toBe('TERMINATED');

    const freshClock = clock();
    const fresh = openNode(freshClock.now);
    expect(fresh.dispatchInbound(fresh.transport(), trunkTestHello(0)).ok).toBe(true);
    expect(fresh.dispatchOutbound(fresh.issueCapability({ purpose: 'test', direction: fresh.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(trunkTestReady(0, 1))).ok).toBe(true);
    expect(fresh.expireIfDue({ generation: 1, syncGeneration: 1 })).toBe(false);
    expect(fresh.phase()).toBe('INITIAL_SYNC');
  });
});

describe('review F12 — the clock is sampled before mutation behind a command boundary', () => {
  it('refuses reentrant lifecycle mutation from inside the now() callback', () => {
    const state = { armed: false, attempts: [] as string[], calls: 0 };
    let link: TrunkLinkOwner;
    const sabotagingNow = () => {
      if (state.armed) {
        state.calls += 1;
        if (state.calls === 1) {
          try { link.beginGeneration(2, link.lifecycleToken()); } catch { state.attempts.push('beginGeneration:threw'); }
          try { link.terminate('reentrant', { lifecycleToken: link.lifecycleToken() }); } catch { state.attempts.push('terminate:threw'); }
          const nested = link.dispatchInbound(link.transport(), { v: 1, t: 'ping', ch: 0, s: 9 });
          state.attempts.push(`dispatchInbound:${nested.ok ? 'ok' : nested.code}`);
        }
      }
      return 0;
    };
    link = createTrunkLinkOwner({
      attachment: TRUNK_TEST_ATTACHMENT, authorizedNodes: ['node-1'], role: 'node', now: sabotagingNow,
    });
    expect(link.dispatchInbound(link.transport(), trunkTestHello(0)).ok).toBe(true);
    state.armed = true;
    const ready = link.dispatchOutbound(link.issueCapability({ purpose: 'test', direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node' }), withoutS(trunkTestReady(0, 1)));
    state.armed = false;
    if (!ready.ok) throw new Error(`expected ready: ${ready.code}`);
    expect(state.attempts).toEqual([
      'beginGeneration:threw',
      'terminate:threw',
      'dispatchInbound:reentrant-command',
    ]);
    expect(state.calls).toBe(1);
    expect(link.generation()).toBe(1);
    expect(link.phase()).toBe('INITIAL_SYNC');
    expect(link.snapshot().sequences).toEqual({ 'node-to-app': 1, 'app-to-node': 1 });
  });
});

const outboundCap = (link: TrunkLinkOwner) => link.issueCapability({
  purpose: 'test',
  direction: link.role() === 'node' ? 'node-to-app' : 'app-to-node',
});

describe('review F2 — exact transport tokens and generation credentials', () => {
  it('binds transport currentness to the exact opaque token object', () => {
    const link = openNode();
    const transport = link.transport();
    expect(link.transport()).toBe(transport);
    expect(openNode().transport().id).not.toBe(transport.id);
    expect(link.dispatchInbound(transport, trunkTestHello(0)).ok).toBe(true);
    expect(link.dispatchInbound({ ...transport }, { v: 1, t: 'ping', ch: 0, s: 1 }))
      .toMatchObject({ ok: false, code: 'stale-transport', observed: false, terminated: false });
    expect(link.snapshot().sequences['app-to-node']).toBe(1);
  });

  it('requires the current lifecycle token for generation transitions', () => {
    const link = openNode();
    expect(() => link.beginGeneration(2)).toThrow(RangeError);
    expect(() => link.beginGeneration(2, { generation: 1 } as never)).toThrow(RangeError);
    expect(link.generation()).toBe(1);
    link.beginGeneration(2, link.lifecycleToken());
    expect(link.generation()).toBe(2);
    expect(() => link.beginGeneration(3, { generation: 2 } as never)).toThrow(RangeError);
    expect(link.generation()).toBe(2);
  });

  it('requires the current lifecycle token to terminate', () => {
    const link = openNode();
    expect(() => link.terminate('boot-failed')).toThrow(RangeError);
    expect(link.termination()).toBeNull();
    link.terminate('boot-failed', { lifecycleToken: link.lifecycleToken() });
    expect(link.termination()).toEqual({ code: 'boot-failed', preAdmission: false });
  });

  it('requires a current outbound capability for dispatcher submission', () => {
    const link = openApp();
    const hello = withoutS(trunkTestHello(0));
    expect(link.dispatchOutbound(undefined as never, hello)).toEqual({ ok: false, code: 'sync-state-invalid' });
    const wrong = link.issueCapability({ purpose: 'test', direction: 'node-to-app' });
    expect(link.dispatchOutbound(wrong, hello)).toEqual({ ok: false, code: 'sync-state-invalid' });
    const cap = outboundCap(link);
    expect(link.dispatchOutbound(cap, hello).ok).toBe(true);
    link.beginGeneration(2, link.lifecycleToken());
    expect(link.dispatchOutbound(cap, withoutS(trunkTestHello(0)))).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.snapshot().sequences['app-to-node']).toBe(0);
  });

  it('requires a current outbound capability to bind a terminal', () => {
    const link = openNode();
    activateTrunkLink(link);
    const request = { attachment: TRUNK_TEST_ATTACHMENT, sid: 's-1', nodeId: 'node-1' };
    expect(link.bindTerminal(undefined as never, request)).toEqual({ ok: false, code: 'sync-state-invalid' });
    const bound = link.bindTerminal(outboundCap(link), request);
    if (!bound.ok) throw new Error(`expected a binding: ${bound.code}`);
    expect(link.bindingForSid('s-1')?.ch).toBe(2);
  });
});

describe('review F1 — capabilities carry no sequence mutation', () => {
  it('exposes neither next() nor observe() on an issued capability', () => {
    const link = openNode();
    const cap = link.issueCapability({ purpose: 'test', direction: 'node-to-app' });
    const surface = cap as unknown as Record<string, unknown>;
    expect(surface.next).toBeUndefined();
    expect(surface.observe).toBeUndefined();
    expect(cap.peek()).toBe(0);
  });
});

describe('review F11 — adapters are fenced by generation-bound capabilities', () => {
  it('keeps a previous-generation catalogue staging from touching the new link', () => {
    const link = openApp();
    activateTrunkApp(link);
    const staging = createTrunkCatalogueStaging({ attachment: TRUNK_TEST_ATTACHMENT, link });
    link.beginGeneration(2, link.lifecycleToken());
    const built = buildTrunkCatalogueSnapshot({
      nodeId: 'node-1',
      snapId: 'snap-1',
      rows: [{
        sid: 's-1', name: 'one', workspaceLabel: 'ws', cliHost: 'cli-1',
        workStatus: '_working', terminalHost: 'node-1', startedAt: '2026-12-11T00:00:00.000Z',
      }],
      catSeq: 1,
      s: 0,
    });
    if (!built.ok) throw new Error(`expected snapshot: ${built.code}`);
    expect(staging.stage(built.records[0]!))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', closesLink: false });
    expect(link.termination()).toBeNull();
    expect(link.generation()).toBe(2);
    expect(link.snapshot().sequences['node-to-app']).toBe(0);
  });

  it('routes link-bound credit lane pulls through dispatcher admission', () => {
    const link = openNode();
    activateTrunkLink(link);
    const lane = createTrunkCreditLane({
      hopId: 'trunk-1', direction: 'node-to-app', ch: 1, attachmentKey: 'test-attachment', link,
    });
    lane.push('node-1', {
      v: 1, t: 'cat.delta', ch: 1, s: 0, catSeq: 0, nodeId: 'node-1', upserts: [], removes: ['a-00'],
    });
    const pulled = lane.pull();
    if (pulled === null) throw new Error('expected a pulled record');
    expect(pulled.s).toBe(2);
    expect(Object.isFrozen(pulled.record)).toBe(true);
    expect(link.admittedOutbound().at(-1)).toMatchObject({ t: 'cat.delta', s: 2, catSeq: 1 });
  });
});

describe('review F8 — terminal wrappers admit through the dispatcher', () => {
  it('admits term.opened into the ordered outbound log', () => {
    const link = openNode();
    activateTrunkLink(link);
    const cap = outboundCap(link);
    const bound = link.bindTerminal(cap, { attachment: TRUNK_TEST_ATTACHMENT, sid: 's-1', nodeId: 'node-1' });
    if (!bound.ok) throw new Error(`expected a binding: ${bound.code}`);
    const opened = link.openTerminal(cap, bound.handle, {
      sid: 's-1', nodeId: 'node-1', generation: 2, incarnation: 1, status: 'open',
      latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none',
      size: { cols: 80, rows: 24 },
    });
    if (!opened.ok) throw new Error(`expected term.opened: ${opened.code}`);
    expect(opened.record).toMatchObject({ t: 'term.opened', s: 2 });
    expect(link.admittedOutbound().at(-1)).toMatchObject({ t: 'term.opened', s: 2 });
  });

  it('admits resume translation records into the ordered outbound log', () => {
    const link = openApp();
    activateTrunkApp(link);
    const resumed = link.translateResume(outboundCap(link), {
      sid: 's-1', nodeId: 'node-1', ch: 2, mode: 'observe', afterSeq: 0, receivedSegBytes: 0,
      cols: 80, rows: 24, epoch: 1, lastAckedInSeq: 0, generation: 9, incarnation: 3,
    });
    if (!resumed.ok) throw new Error(`expected resume translation: ${resumed.code}`);
    expect(resumed.records.map((record) => record.t)).toEqual(['term.open', 'term.in.sync']);
    expect(link.admittedOutbound().slice(-2).map((record) => record.t)).toEqual(['term.open', 'term.in.sync']);
  });
});

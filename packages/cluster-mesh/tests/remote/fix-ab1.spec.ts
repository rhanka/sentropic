// RM-C A/B review closure (REVIEW-ab.md) — RED pins for the fix lots,
// appended lot by lot. Each describe names the finding it closes; the
// scoped tests/remote run is the evidence record (see FIX-AB-1.md).
import { describe, expect, it } from 'vitest';
import { createTrunkLinkOwner, type TrunkLinkOwner } from '../../src/trunk/link.js';
import { buildTrunkAuthorityImage } from '../../src/trunk/state-sync.js';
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
  createTrunkLinkOwner({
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
    link.terminate('catalogue-cat-seq');
    expect(link.snapshot().authorityActive).toBe(false);
  });

  it('discards a partially staged image on termination', () => {
    const link = openNode();
    const transport = link.transport();
    expect(link.dispatchInbound(transport, trunkTestHello(0)).ok).toBe(true);
    expect(link.dispatchOutbound(withoutS(trunkTestReady(0, 1))).ok).toBe(true);
    expect(link.dispatchInbound(transport, image(1).records[0] as Record<string, unknown>).ok).toBe(true);
    link.terminate('link-sequence');
    expect(link.snapshot().authorityActive).toBe(false);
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
    expect(link.dispatchInbound(transport, image(4, 2).records[0] as Record<string, unknown>).ok).toBe(true);
    expect(link.phase()).toBe('REFRESHING');
    const capability = link.issueCapability({ purpose: 'test', direction: 'node-to-app' });
    expect(capability.assertOpen()).toEqual({ ok: true });
    clocked.at(1_000 + 15_000);
    // I4: at the deadline the refresh-open predicate is closed even though
    // no timer callback has run.
    expect(capability.assertOpen()).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.bindTerminal({ attachment: TRUNK_TEST_ATTACHMENT, sid: 's-1', nodeId: 'node-1' }))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
  });
});

const openApp = (now?: () => number): TrunkLinkOwner =>
  createTrunkLinkOwner({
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
  const transport = link.transport();
  expect(link.dispatchOutbound(withoutS(trunkTestHello(0))).ok).toBe(true);
  expect(link.dispatchInbound(transport, trunkTestReady(0)).ok).toBe(true);
  for (const record of built.records) {
    expect(link.dispatchOutbound(withoutS(record)).ok).toBe(true);
  }
};

describe('review F3 — acknowledgement and activation substates', () => {
  it('refuses state.applied with no staged image and never activates on it', () => {
    const link = openApp();
    const transport = link.transport();
    expect(link.dispatchOutbound(withoutS(trunkTestHello(0))).ok).toBe(true);
    expect(link.dispatchInbound(transport, trunkTestReady(0)).ok).toBe(true);
    expect(link.dispatchInbound(transport, appliedRecord(image(1), 1)))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
    expect(link.phase()).toBe('TERMINATED');
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
  });

  it('keeps the app syncing on the acknowledgement and activates only on state.active', () => {
    const link = openApp();
    const transport = link.transport();
    const built = image(1);
    appStaged(link, built);
    expect(link.dispatchInbound(transport, appliedRecord(built, 1)).ok).toBe(true);
    // §7.2: the acknowledgement alone never opens the gate.
    expect(link.phase()).toBe('INITIAL_SYNC');
    expect(link.assertActive()).toEqual({ ok: false, code: 'sync-state-invalid' });
    const active = link.dispatchOutbound(withoutS(activeRecord(built, 0)));
    if (!active.ok) throw new Error(`expected state.active: ${active.code}`);
    expect(active.record.s).toBe(3);
    expect(link.phase()).toBe('ACTIVE');
    expect(link.snapshot().sequences).toEqual({ 'node-to-app': 2, 'app-to-node': 4 });
  });

  it('refuses outbound state.active before the peer acknowledgement, consuming no s', () => {
    const link = openApp();
    const built = image(1);
    appStaged(link, built);
    expect(link.dispatchOutbound(withoutS(activeRecord(built, 0))))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.phase()).toBe('INITIAL_SYNC');
    expect(link.snapshot().sequences['app-to-node']).toBe(3);
  });

  it('terminates on an acknowledgement whose image identity does not match', () => {
    const link = openApp();
    const transport = link.transport();
    const built = image(1);
    appStaged(link, built);
    const forged = { ...appliedRecord(built, 1), imageSha256: '0'.repeat(64) };
    expect(link.dispatchInbound(transport, forged))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
    expect(link.phase()).toBe('TERMINATED');
  });

  it('terminates on a duplicate acknowledgement', () => {
    const link = openApp();
    const transport = link.transport();
    const built = image(1);
    appStaged(link, built);
    expect(link.dispatchInbound(transport, appliedRecord(built, 1)).ok).toBe(true);
    expect(link.dispatchInbound(transport, appliedRecord(built, 2)))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
  });
});

describe('review F4 — ready correlation and closure transitions', () => {
  it('refuses outbound ready before the inbound hello completes the handshake', () => {
    const link = openNode();
    expect(link.dispatchOutbound(withoutS(trunkTestReady(0, 1))))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.snapshot().sequences['node-to-app']).toBe(0);
    expect(link.phase()).toBe('HANDSHAKING');
  });

  it('terminates on inbound ready before the outbound hello', () => {
    const link = openApp();
    expect(link.dispatchInbound(link.transport(), trunkTestReady(0)))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
    expect(link.phase()).toBe('TERMINATED');
  });

  it('refuses ready records whose linkGeneration is not the current generation', () => {
    const app = openApp();
    expect(app.dispatchOutbound(withoutS(trunkTestHello(0))).ok).toBe(true);
    expect(app.dispatchInbound(app.transport(), trunkTestReady(0, 99)))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });

    const node = openNode();
    expect(node.dispatchInbound(node.transport(), trunkTestHello(0)).ok).toBe(true);
    expect(node.dispatchOutbound(withoutS(trunkTestReady(0, 99))))
      .toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(node.snapshot().sequences['node-to-app']).toBe(0);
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
    const warned = openApp();
    activateTrunkApp(warned);
    const warnS = warned.snapshot().sequences['node-to-app'];
    expect(warned.dispatchInbound(warned.transport(), {
      v: 1, t: 'enrol.lifecycle', ch: 0, s: warnS,
      kind: 'expiry-warning', hardExpiresAt: '2027-03-11T00:00:00.000Z', daysRemaining: 14,
    })).toMatchObject({ ok: true });
    expect(warned.phase()).toBe('ACTIVE');

    const expiredLink = openApp();
    activateTrunkApp(expiredLink);
    const expiredS = expiredLink.snapshot().sequences['node-to-app'];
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
    expect(link.dispatchOutbound(withoutS(trunkTestHello(0))).ok).toBe(true);
    expect(link.dispatchInbound(transport, trunkTestReady(0)).ok).toBe(true);
    const begin = built.records[0] as Record<string, unknown>;
    expect(link.dispatchOutbound(withoutS(begin)).ok).toBe(true);
    expect(link.dispatchOutbound(withoutS(begin))).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.syncGeneration()).toBe(1);
    // The admitted attempt is still staged: its end completes admission.
    expect(link.dispatchOutbound(withoutS(built.records[1] as Record<string, unknown>)).ok).toBe(true);
  });

  it('terminates on a duplicate inbound begin instead of restaging it', () => {
    const link = openNode();
    const transport = link.transport();
    expect(link.dispatchInbound(transport, trunkTestHello(0)).ok).toBe(true);
    expect(link.dispatchOutbound(withoutS(trunkTestReady(0, 1))).ok).toBe(true);
    const begin = image(1).records[0] as Record<string, unknown>;
    expect(link.dispatchInbound(transport, begin).ok).toBe(true);
    expect(link.dispatchInbound(transport, { ...begin, s: 2 }))
      .toMatchObject({ ok: false, code: 'sync-state-invalid', observed: true, terminated: true });
  });

  it('terminates on a lower-generation inbound restart', () => {
    const link = openNode();
    const transport = link.transport();
    expect(link.dispatchInbound(transport, trunkTestHello(0)).ok).toBe(true);
    expect(link.dispatchOutbound(withoutS(trunkTestReady(0, 1))).ok).toBe(true);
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
    expect(link.dispatchOutbound(withoutS(badBegin))).toEqual({ ok: false, code: 'sync-state-invalid' });
    expect(link.phase()).toBe('ACTIVE');
    expect(link.deadlineAt()).toBeNull();
    expect(link.syncGeneration()).toBe(1);
    expect(link.snapshot().sequences).toEqual(before.sequences);
  });
});

describe('review F10 — envelope admission precedes observation, domain validation follows', () => {
  it('observes a domain-invalid record with a trustworthy envelope before refusing it', () => {
    const link = openNode();
    activateTrunkLink(link);
    const s = link.snapshot().sequences['app-to-node'];
    // cat.delta without nodeId: envelope { v, t, ch, s } is trustworthy,
    // the domain payload is not (§3.2 observation semantics).
    expect(link.dispatchInbound(link.transport(), {
      v: 1, t: 'cat.delta', ch: 1, s, catSeq: 1, upserts: [], removes: [],
    })).toMatchObject({
      ok: false, code: 'trunk_schema_missing_field', observed: true, terminated: true, preAdmission: false,
    });
    expect(link.snapshot().sequences['app-to-node']).toBe(s + 1);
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

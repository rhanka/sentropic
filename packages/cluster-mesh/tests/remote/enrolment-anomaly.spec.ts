// RM-E increment 4 — anomaly and habit memory (Suite 9): the
// unauthenticated safety invariant, pong-only displacement proof, per-event
// evidence-class vectors in unavailable and trusted-proxy fixtures,
// snapshot binding with G1/G2 confirmation-time re-classification,
// anti-poisoning, idempotent step-up, and clause 27 reader/privacy rules.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CLIENT_META,
  SESSION,
  USER_ID,
  doHandshake,
  doRefresh,
  enrolNode,
  makeAuthority,
  makeKey,
  makeProof,
  makeStore,
  mintProof,
  type AuthorityFixture,
} from './enrolment-testkit.js';
import {
  anomalyCountsView,
  canReadAnomalySink,
  canReadHabitDetail,
  classifySoftSignals,
  evaluateDisplacementProbe,
  habitDetailForViewer,
  ipInCidr,
  isProbeId,
  resolveCoarseNetwork,
  resolveTrustedClientIp,
  type HabitProfile,
} from '../../src/node-enrolment/index.js';

const profile = (over: Partial<HabitProfile> = {}): HabitProfile => ({
  knownNetworks: [{ asn: 'AS64500', country: 'CA', firstSeenAt: '2026-12-01T10:00:00.000Z', lastSeenAt: '2026-12-09T10:00:00.000Z' }],
  knownFingerprints: [{ clientFamily: 'h2a/0', platform: 'linux', arch: 'x64', firstSeenAt: '2026-12-01T10:00:00.000Z', lastSeenAt: '2026-12-09T10:00:00.000Z' }],
  lastObserved: null,
  ...over,
});

const probeId = (): string => randomBytes(16).toString('base64url');

const confirmProof = (fixture: AuthorityFixture, record: {
  enrolmentRef: string;
  stepUpChallengeId?: string;
  stepUpSetAt?: string;
}) => mintProof(fixture, {
  purpose: 'anomaly-step-up',
  targetId: `${record.enrolmentRef}:${record.stepUpChallengeId}`,
  stepUpIssuedAt: record.stepUpSetAt
    ? new Date(Date.parse(record.stepUpSetAt) + 1000).toISOString()
    : fixture.clock.nowIso(),
});

const trustedFixture = async () => makeAuthority({
  edgeClientIpMode: 'trusted-proxy',
  trustedProxyCidrs: ['198.51.100.0/24', '203.0.113.0/24'],
  networkLookup: {
    lookup: (ip: string) => (ip.startsWith('198.51.100.')
      ? { asn: 'AS64500', country: 'CA' }
      : { asn: 'AS64496', country: 'FR' }),
    snapshotAgeDays: () => 3,
  },
});

describe('RM-E anomaly pure vectors (Suite 9)', () => {
  it('pins probeId shape and pong-only displacement semantics', () => {
    expect(isProbeId('a'.repeat(22))).toBe(true);
    expect(isProbeId('a'.repeat(21))).toBe(false);
    expect(isProbeId('a'.repeat(23))).toBe(false);
    expect(isProbeId(`${'a'.repeat(21)}=`)).toBe(false);
    const id = probeId();
    expect(evaluateDisplacementProbe({ probeId: id, pongProbeId: id, pongAfterNewSocketOpened: true })).toBe('link.active_supersede');
    expect(evaluateDisplacementProbe({ probeId: id, pongProbeId: null, pongAfterNewSocketOpened: true })).toBeNull();
    expect(evaluateDisplacementProbe({ probeId: id, pongProbeId: undefined, pongAfterNewSocketOpened: true })).toBeNull();
    expect(evaluateDisplacementProbe({ probeId: id, pongProbeId: probeId(), pongAfterNewSocketOpened: true })).toBeNull();
    expect(evaluateDisplacementProbe({ probeId: id, pongProbeId: id, pongAfterNewSocketOpened: false })).toBeNull();
  });

  it('classifies per-event soft signals with zero hour/volume inputs', () => {
    const base = profile();
    expect(classifySoftSignals(base, { source: 'refresh', clientMeta: CLIENT_META, asn: 'AS64500', country: 'CA', observedAt: '2026-12-09T11:00:00.000Z' })).toEqual([]);
    expect(classifySoftSignals(base, { source: 'refresh', clientMeta: { clientVersion: 'h2a/0.28.1', platform: 'linux', arch: 'x64' }, observedAt: '2026-12-09T11:00:00.000Z' })).toEqual([]);
    expect(classifySoftSignals(base, { source: 'handshake', clientMeta: { clientVersion: 'h2a/1.0.0', platform: 'linux', arch: 'x64' }, observedAt: '2026-12-09T11:00:00.000Z' })).toEqual(['client.meta_change']);
    expect(classifySoftSignals(base, { source: 'refresh', clientMeta: CLIENT_META, asn: 'AS64496', country: 'FR', observedAt: '2026-12-09T11:00:00.000Z' })).toEqual(['net.new_network']);
    expect(classifySoftSignals(base, { source: 'refresh', clientMeta: CLIENT_META, asn: 'AS64500', country: 'FR', observedAt: '2026-12-09T11:00:00.000Z' })).toEqual(['net.new_network']);
    // Same confirmed pair from any address: the observation carries only
    // the pair, so an address change inside it is no outcome by construction.
    expect(classifySoftSignals(base, { source: 'refresh', clientMeta: CLIENT_META, asn: 'AS64500', country: 'CA', observedAt: '2026-12-09T03:00:00.000Z' })).toEqual([]);
  });

  it('resolves trusted client IPs CIDR-only and fails closed', () => {
    expect(resolveTrustedClientIp('198.51.100.9', '203.0.113.5, 198.51.100.1', ['198.51.100.0/24']))
      .toEqual({ mode: 'trusted-proxy', ip: '203.0.113.5' });
    expect(resolveTrustedClientIp('198.51.100.9', null, ['198.51.100.0/24']))
      .toEqual({ mode: 'trusted-proxy', ip: '198.51.100.9' });
    expect(resolveTrustedClientIp('192.0.2.9', '203.0.113.5', ['198.51.100.0/24']))
      .toEqual({ mode: 'unavailable' });
    expect(resolveTrustedClientIp('198.51.100.9', '203.0.113.5', []))
      .toEqual({ mode: 'unavailable' });
    expect(ipInCidr('2001:db8::1', '2001:db8::/32')).toBe(true);
    expect(ipInCidr('2001:db9::1', '2001:db8::/32')).toBe(false);
    const lookup = { lookup: () => ({ asn: 'AS64500', country: 'CA' }), snapshotAgeDays: () => 91 };
    expect(resolveCoarseNetwork({
      mode: 'trusted-proxy', peerIp: '198.51.100.9', trustedProxyCidrs: ['198.51.100.0/24'], lookup,
    })).toBeUndefined();
    expect(resolveCoarseNetwork({
      mode: 'unavailable', peerIp: '198.51.100.9', xffHeader: '203.0.113.5',
      trustedProxyCidrs: ['198.51.100.0/24'],
      lookup: { lookup: () => ({ asn: 'AS1', country: 'CA' }), snapshotAgeDays: () => 1 },
    })).toBeUndefined();
  });
});

describe('RM-E anomaly engine (Suite 9)', () => {
  it('raises one snapshot-bound step-up for a client change and keeps refresh committing', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const changed = await doRefresh(fixture, key, record, {
        clientMeta: { clientVersion: 'h2a/1.0.0', platform: 'linux', arch: 'x64' },
      });
      expect(changed.ok).toBe(true);
      if (changed.ok) {
        expect(changed.value.stepUpRequired).toBe(true);
      }
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stored?.status).toBe('step-up-required');
      expect(stored?.stepUpSnapshot?.signalCodes).toEqual(['client.meta_change']);
      expect(stored?.stepUpSnapshot?.source).toBe('refresh');
      expect(stored?.stepUpSnapshot?.linkGeneration).toBeUndefined();
      expect(fixture.authority.usageGate(stored as never, 'sessions.observe').ok).toBe(true);
      expect(fixture.authority.usageGate(stored as never, 'sessions.operate')).toEqual({ ok: false, code: 'refused-step-up-required' });
      // Idempotent while pending: refreshes commit, snapshot unchanged.
      const snapshotBefore = stored?.stepUpSnapshot;
      const challengeBefore = stored?.stepUpChallengeId;
      expect((await doRefresh(fixture, key, record, {
        clientMeta: { clientVersion: 'h2a/2.0.0', platform: 'linux', arch: 'x64' },
      })).ok).toBe(true);
      const after = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(after?.stepUpSnapshot).toEqual(snapshotBefore);
      expect(after?.stepUpChallengeId).toBe(challengeBefore);
    } finally {
      fixture.close();
    }
  });

  it('ignores forged forwarding headers in unavailable mode', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const network = fixture.authority.coarseNetworkFor('203.0.113.9', '198.51.100.7');
      expect(network).toBeUndefined();
      expect((await doRefresh(fixture, key, record, { network })).ok).toBe(true);
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stored?.stepUpRequired).toBe(false);
    } finally {
      fixture.close();
    }
  });

  it('promotes exactly the displayed snapshot on confirmation and rejects stale proofs', async () => {
    const fixture = await trustedFixture();
    try {
      const { key, approved } = await enrolNode(fixture, {
        network: { asn: 'AS64500', country: 'CA' },
      });
      const record = approved.enrolment;
      fixture.clock.advanceMs(60_000);
      const moved = await doRefresh(fixture, key, record, { network: { asn: 'AS64496', country: 'FR' } });
      expect(moved.ok).toBe(true);
      const pending = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(pending?.stepUpSnapshot?.asn).toBe('AS64496');
      // Prior-login proof and not-yet-issued proof are both refused.
      const priorLogin = await fixture.authority.confirmAnomalyStepUp({
        enrolmentRef: record.enrolmentRef,
        session: SESSION,
        proof: makeProof(fixture, {
          purpose: 'site-login', targetId: `${record.enrolmentRef}:${pending?.stepUpChallengeId}`,
          stepUpIssuedAt: new Date(Date.parse(pending?.stepUpSetAt ?? '') + 1000).toISOString(),
        }),
      });
      expect(priorLogin).toEqual({ ok: false, code: 'step-up-target-mismatch' });
      const stale = await fixture.authority.confirmAnomalyStepUp({
        enrolmentRef: record.enrolmentRef,
        session: SESSION,
        proof: await mintProof(fixture, {
          purpose: 'anomaly-step-up', targetId: `${record.enrolmentRef}:${pending?.stepUpChallengeId}`,
          stepUpIssuedAt: pending?.stepUpSetAt ?? '',
        }),
      });
      expect(stale).toEqual({ ok: false, code: 'step-up-proof-stale' });
      fixture.clock.advanceMs(1000);
      const confirmed = await fixture.authority.confirmAnomalyStepUp({
        enrolmentRef: record.enrolmentRef,
        session: SESSION,
        proof: await confirmProof(fixture, pending as never),
        heldAction: 'sessions.operate',
      });
      expect(confirmed.ok).toBe(true);
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stored?.stepUpRequired).toBe(false);
      expect(stored?.stepUpSnapshot).toBeUndefined();
      const profileAfter = await fixture.authority.store.readHabitProfile({
        meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: record.enrolmentRef,
      });
      expect(profileAfter.knownNetworks.map((entry) => entry.asn).sort()).toEqual(['AS64496', 'AS64500']);
      // The sink never carries coarse location.
      const sinkJson = JSON.stringify(fixture.audit.events);
      expect(sinkJson).not.toContain('AS64496');
      expect(sinkJson).not.toContain('"asn"');
      expect(sinkJson).not.toContain('"country"');
      const cleared = fixture.audit.events.find((event) => event.kind === 'enrolment.anomaly.step_up_cleared');
      expect(cleared?.signalCodes).toEqual(['net.new_network']);
      expect(cleared?.networkSignalsMode).toBe('trusted-proxy');
    } finally {
      fixture.close();
    }
  });

  it('never promotes unconfirmed observations and protects confirmed entries', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const scope = { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: record.enrolmentRef };
      // Fill the confirmed fingerprint capacity (4) directly as 2FA acts did.
      for (const family of ['h2a/1', 'h2a/2', 'h2a/3']) {
        await fixture.authority.store.insertKnownFingerprint(scope, {
          clientFamily: family, platform: 'linux', arch: 'x64',
          firstSeenAt: '2026-12-09T10:00:00.000Z', lastSeenAt: '2026-12-09T10:00:00.000Z',
        });
      }
      const rogueMeta = { clientVersion: 'h2a/9.0.0', platform: 'linux', arch: 'x64' };
      expect((await doRefresh(fixture, key, record, { clientMeta: rogueMeta })).ok).toBe(true);
      // Slow repeated observations over days change nothing while pending.
      for (const iso of ['2026-12-19T10:00:00.000Z', '2026-12-29T10:00:00.000Z']) {
        fixture.clock.set(iso);
        expect((await doRefresh(fixture, key, record, { clientMeta: rogueMeta })).ok).toBe(true);
      }
      const profileAfter = await fixture.authority.store.readHabitProfile(scope);
      expect(profileAfter.knownFingerprints.map((entry) => entry.clientFamily).sort())
        .toEqual(['h2a/0', 'h2a/1', 'h2a/2', 'h2a/3']);
      expect(profileAfter.lastObserved?.clientMeta.clientVersion).toBe('h2a/9.0.0');
    } finally {
      fixture.close();
    }
  });

  it('re-classifies the current link at confirmation (G1/G2 refused, then released)', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const metaG1 = { clientVersion: 'h2a/1.0.0', platform: 'linux', arch: 'x64' };
      const metaG2 = { clientVersion: 'h2a/2.0.0', platform: 'linux', arch: 'x64' };
      expect((await doHandshake(fixture, key, record, { clientMeta: metaG1 })).ok).toBe(true);
      const pendingG1 = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(pendingG1?.stepUpSnapshot?.linkGeneration).toBe(1);
      expect((await doHandshake(fixture, key, record, { clientMeta: metaG2 })).ok).toBe(true);
      const stillG1 = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stillG1?.stepUpSnapshot?.clientMeta.clientVersion).toBe('h2a/1.0.0');
      fixture.clock.advanceMs(1000);
      const confirmed = await fixture.authority.confirmAnomalyStepUp({
        enrolmentRef: record.enrolmentRef,
        session: SESSION,
        proof: await confirmProof(fixture, pendingG1 as never),
        heldAction: 'sessions.operate',
      });
      expect(confirmed).toMatchObject({ ok: true, value: { cleared: true, heldActionReleased: false, freshStepUp: true } });
      const scope = { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: record.enrolmentRef };
      const profileMid = await fixture.authority.store.readHabitProfile(scope);
      expect(profileMid.knownFingerprints.map((entry) => entry.clientFamily).sort()).toEqual(['h2a/0', 'h2a/1']);
      const fresh = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(fresh?.stepUpSnapshot?.clientMeta.clientVersion).toBe('h2a/2.0.0');
      expect(fresh?.stepUpSnapshot?.linkGeneration).toBe(2);
      // Confirming the fresh G2 snapshot releases the held action.
      fixture.clock.advanceMs(1000);
      const confirmedG2 = await fixture.authority.confirmAnomalyStepUp({
        enrolmentRef: record.enrolmentRef,
        session: SESSION,
        proof: await confirmProof(fixture, fresh as never),
        heldAction: 'sessions.operate',
      });
      expect(confirmedG2).toMatchObject({ ok: true, value: { cleared: true, heldActionReleased: true, freshStepUp: false } });
    } finally {
      fixture.close();
    }
  });

  it('revokes both links only on exact pong proof and blacklists the key', async () => {
    const closed: string[] = [];
    const fixture = await makeAuthority({
      onLinkClose: (event) => { closed.push(`${event.enrolmentRef}:${event.reason}`); },
    });
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      expect((await doHandshake(fixture, key, record)).ok).toBe(true);
      const id = probeId();
      const proven = await doHandshake(fixture, key, record, {
        displacement: { probeId: id, pongProbeId: id, pongAfterNewSocketOpened: true },
      });
      expect(proven).toEqual({ ok: false, code: 'proven-custody', retryable: false });
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stored?.status).toBe('revoked');
      expect(stored?.revokedBy).toBe('anomaly-engine');
      expect(stored?.stepUpSnapshot).toBeUndefined();
      expect(await fixture.authority.store.isPublicKeyBlacklisted(key.publicKey)).toBe(true);
      const profileAfter = await fixture.authority.store.readHabitProfile({
        meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: record.enrolmentRef,
      });
      expect(profileAfter).toEqual({ knownNetworks: [], knownFingerprints: [], lastObserved: null });
      expect(closed).toContain(`${record.enrolmentRef}:proven-custody`);
      const pRow = fixture.audit.events.find((event) => event.kind === 'enrolment.anomaly.revoked');
      expect(pRow?.linkGenerations).toEqual([1, 2]);
      expect(pRow?.signalCodes).toEqual(['link.active_supersede']);
      expect(JSON.stringify(pRow)).not.toContain('asn');
      // No confirmation exists for proven custody; the key cannot re-enrol.
      expect(await fixture.authority.confirmAnomalyStepUp({
        enrolmentRef: record.enrolmentRef, session: SESSION, proof: null,
      })).toEqual({ ok: false, code: 'step-up-not-pending' });
    } finally {
      fixture.close();
    }
  });

  it('produces no outcome for silent roams, routine pongs and buffered displacements', async () => {
    const negatives: Array<{ name: string; make: (id: string) => unknown }> = [
      { name: 'silent half-open socket', make: (id) => ({ probeId: id, pongProbeId: null, pongAfterNewSocketOpened: true }) },
      { name: 'routine pong without probeId', make: (id) => ({ probeId: id, pongProbeId: undefined, pongAfterNewSocketOpened: true }) },
      { name: 'pong echoing a stale probeId', make: (id) => ({ probeId: id, pongProbeId: probeId(), pongAfterNewSocketOpened: true }) },
      { name: 'pong buffered from before the new socket', make: (id) => ({ probeId: id, pongProbeId: id, pongAfterNewSocketOpened: false }) },
    ];
    for (const vector of negatives) {
      const fixture = await makeAuthority();
      try {
        const { key, approved } = await enrolNode(fixture);
        const record = approved.enrolment;
        expect((await doHandshake(fixture, key, record)).ok).toBe(true);
        const outcome = await doHandshake(fixture, key, record, {
          displacement: vector.make(probeId()) as never,
        });
        expect(outcome.ok, vector.name).toBe(true);
        const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
        expect(stored?.status, vector.name).toBe('live');
        expect(stored?.stepUpRequired, vector.name).toBe(false);
      } finally {
        fixture.close();
      }
    }
    // Displacement with no probe engagement at all (buffered frames flush):
    // the new link simply supersedes and no anomaly outcome runs.
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      expect((await doHandshake(fixture, key, record)).ok).toBe(true);
      expect((await doHandshake(fixture, key, record)).ok).toBe(true);
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stored?.status).toBe('live');
      expect(stored?.stepUpRequired).toBe(false);
      expect(fixture.audit.events.some((event) => event.kind === 'enrolment.anomaly.revoked')).toBe(false);
    } finally {
      fixture.close();
    }
  });

  it('seeds trusted-proxy networks only through 2FA and stays idempotent when empty', async () => {
    const shared = await makeStore();
    const plain = await makeAuthority({ sharedStore: shared });
    try {
      const { key, approved } = await enrolNode(plain, { nodeId: 'node-activate' });
      const record = approved.enrolment;
      const trusted = await makeAuthority({
        sharedStore: shared,
        edgeClientIpMode: 'trusted-proxy',
        trustedProxyCidrs: ['198.51.100.0/24'],
        networkLookup: {
          lookup: () => ({ asn: 'AS64500', country: 'CA' }),
          snapshotAgeDays: () => 1,
        },
      });
      try {
        const network = trusted.authority.coarseNetworkFor('198.51.100.9', null);
        expect(network).toEqual({ asn: 'AS64500', country: 'CA' });
        expect((await doRefresh(trusted, key, record, { network })).ok).toBe(true);
        const pending = await trusted.authority.store.findEnrolment(record.enrolmentRef);
        expect(pending?.stepUpSnapshot?.signalCodes).toEqual(['net.new_network']);
        const challengeId = pending?.stepUpChallengeId;
        expect((await doRefresh(trusted, key, record, { network })).ok).toBe(true);
        const again = await trusted.authority.store.findEnrolment(record.enrolmentRef);
        expect(again?.stepUpChallengeId).toBe(challengeId);
        // Observe stays open while pending.
        expect(trusted.authority.usageGate(again as never, 'sessions.observe').ok).toBe(true);
      } finally {
        trusted.close();
      }
    } finally {
      plain.close();
    }
  });

  it('enforces clause 27 reader rules and owner-only habit reset', async () => {
    const fixture = await makeAuthority();
    try {
      const { approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const scope = { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: record.enrolmentRef };
      const profileNow = await fixture.authority.store.readHabitProfile(scope);
      const owner = { userId: USER_ID, tenantId: 'sentropic', role: 'member' as const };
      const other = { userId: 'user-2', tenantId: 'sentropic', role: 'member' as const };
      const tenantAdmin = { userId: 'admin-1', tenantId: 'sentropic', role: 'tenant-admin' as const };
      const workspaceAdmin = { userId: 'ws-1', tenantId: 'sentropic', role: 'workspace-admin' as const };
      expect(canReadHabitDetail(record, owner)).toBe(true);
      expect(canReadHabitDetail(record, other)).toBe(false);
      expect(canReadHabitDetail(record, tenantAdmin)).toBe(false);
      expect(canReadAnomalySink(record, tenantAdmin)).toBe(true);
      expect(canReadAnomalySink(record, workspaceAdmin)).toBe(false);
      expect(habitDetailForViewer(profileNow, record, other)).toBeNull();
      expect(habitDetailForViewer(profileNow, record, owner)).toEqual(profileNow);
      expect(anomalyCountsView(fixture.audit.events)).toEqual({ stepUpRequired: 0, stepUpCleared: 0, revoked: 0 });
      expect(await fixture.authority.resetHabits({
        enrolmentRef: record.enrolmentRef,
        session: { userId: 'user-2', siteSessionId: 'site-x' },
      })).toEqual({ ok: false, code: 'habit-reader-refused' });
      expect(await fixture.authority.resetHabits({
        enrolmentRef: record.enrolmentRef, session: SESSION,
      })).toEqual({ ok: true, value: { reset: true } });
      expect(await fixture.authority.store.readHabitProfile(scope)).toEqual({
        knownNetworks: [], knownFingerprints: [], lastObserved: null,
      });
    } finally {
      fixture.close();
    }
  });
});

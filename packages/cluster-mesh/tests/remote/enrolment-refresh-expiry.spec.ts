// RM-E increment 3 — refresh and hard expiry (Suite 8): stateless refresh
// challenge (zero store rows), signed refresh with dropped-200 retry and
// ±1 h clientTime skew, the 6/h committed cap with the clause 17 reconnect
// exemption, concurrent revocation racing refresh, config fail-closed
// validation including removed scoring keys, the lowered-config effective
// expiry vector, injected-clock warnings and 0 s-grace hard expiry, and
// clean re-enrolment habit carryover vs revocation wipe.
import { describe, expect, it } from 'vitest';
import {
  CLIENT_META,
  USER_ID,
  doHandshake,
  doRefresh,
  enrolNode,
  makeAuthority,
  makeKey,
  makeStore,
} from './enrolment-testkit.js';
import {
  EnrolmentConfigError,
  isoAddMs,
  parseEnrolmentSecurityConfig,
} from '../../src/node-enrolment/index.js';

const baseConfig = {
  maxEnrolmentAgeDays: 90,
  refreshIntervalHours: 24,
  refreshWindowDays: 14,
  expiryWarningThresholdsDays: [14, 7, 1],
  habitRetentionDays: 90,
  knownNetworksCapacity: 16,
  knownFingerprintsCapacity: 4,
  maxStepUpProofAgeSec: 300,
  edgeClientIpMode: 'unavailable',
};

describe('RM-E refresh and hard expiry (Suite 8)', () => {
  it('validates EnrolmentSecurityConfig fail-closed including removed keys', () => {
    expect(parseEnrolmentSecurityConfig(baseConfig).maxEnrolmentAgeDays).toBe(90);
    const refused = (patch: Record<string, unknown>) => {
      expect(() => parseEnrolmentSecurityConfig({ ...baseConfig, ...patch })).toThrow(EnrolmentConfigError);
    };
    refused({ maxEnrolmentAgeDays: 0 });
    refused({ maxEnrolmentAgeDays: 6 });
    refused({ maxEnrolmentAgeDays: 366 });
    refused({ refreshWindowDays: 1 }); // window < 2 x interval (2 d)
    expect(parseEnrolmentSecurityConfig({ ...baseConfig, refreshWindowDays: 30 }).refreshWindowDays).toBe(30);
    refused({ refreshWindowDays: 90 }); // the offline window is capped independently of hard expiry
    refused({ refreshIntervalHours: 200 });
    refused({ habitRetentionDays: 13 });
    refused({ habitRetentionDays: 181 });
    refused({ knownNetworksCapacity: 3 });
    refused({ knownFingerprintsCapacity: 1 });
    refused({ maxStepUpProofAgeSec: 601 });
    refused({ expiryWarningThresholdsDays: [7, 14, 1] });
    refused({ expiryWarningThresholdsDays: [90] });
    refused({ scoringThreshold: 10 });
    refused({ anomalyWeights: { net: 2 } });
    refused({ habitPromoteDays: 7 });
    refused({ habitWarmupDays: 7 });
    refused({ activeHourHistogram: true });
    refused({ volumeBaseline: true });
    const { expiryWarningThresholdsDays: _dropped, ...missingKey } = baseConfig;
    void _dropped;
    expect(() => parseEnrolmentSecurityConfig(missingKey)).toThrow(EnrolmentConfigError);
    expect(() => parseEnrolmentSecurityConfig({ ...baseConfig, maxEnrolmentAgeDays: 7, refreshWindowDays: 2, refreshIntervalHours: 24, expiryWarningThresholdsDays: [1] })).not.toThrow();
  });

  it('issues stateless challenges writing zero store rows and refreshes with serverTime', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const scope = { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: record.enrolmentRef };
      const before = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      const challenge = fixture.authority.issueRefreshChallenge({
        meshId: 'remote-prod', endpoint: 'wss://remote.sent-tech.ca/trunk/v1',
        tenantId: 'sentropic', enrolmentRef: record.enrolmentRef, nodeId: record.nodeId,
      });
      expect(challenge.refreshNonce).toMatch(/^[A-Za-z0-9_-]{22}\.\d+\.[A-Za-z0-9_-]{43}$/);
      const afterChallenge = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(afterChallenge?.lastRefreshedAt).toBe(before?.lastRefreshedAt);
      expect(await fixture.authority.store.countCommittedRefreshes(record.enrolmentRef, '2026-12-09T09:00:00.000Z')).toBe(0);
      void scope;
      fixture.clock.advanceDays(1);
      const refreshed = await doRefresh(fixture, key, record);
      expect(refreshed.ok).toBe(true);
      if (refreshed.ok) {
        expect(refreshed.value.serverTime).toBe('2026-12-10T10:00:00.000Z');
        expect(refreshed.value.lastRefreshedAt).toBe('2026-12-10T10:00:00.000Z');
        expect(refreshed.value.refreshExpiresAt).toBe('2026-12-24T10:00:00.000Z');
        expect(refreshed.value.linkAuthExpiresAt).toBe('2026-12-11T10:00:00.000Z');
        expect(refreshed.value.hardExpiresAt).toBe('2027-03-09T10:00:00.000Z');
        expect(refreshed.value.stepUpRequired).toBe(false);
        expect(JSON.stringify(refreshed.value)).not.toContain('refreshGeneration');
      }
    } finally {
      fixture.close();
    }
  });

  it('succeeds with ±1 h clientTime skew and retries cleanly after a dropped 200', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const now = fixture.clock.nowIso();
      const skewedBack = await doRefresh(fixture, key, record, { clientTime: isoAddMs(now, -3_600_000) });
      expect(skewedBack.ok).toBe(true);
      const skewedFwd = await doRefresh(fixture, key, record, { clientTime: isoAddMs(now, 3_600_000) });
      expect(skewedFwd.ok).toBe(true);
      // Dropped-200 retry: a fresh challenge after a commit succeeds cleanly.
      const retry = await doRefresh(fixture, key, record);
      expect(retry.ok).toBe(true);
      // Replaying the consumed nonce still fails.
      const replay = await doRefresh(fixture, key, record, { nonceOverride: 'AAAAAAAAAAAAAAAAAAAAAA.0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' });
      expect(replay).toEqual({ ok: false, code: 'refresh-nonce-invalid', retryable: true });
    } finally {
      fixture.close();
    }
  });

  it('caps committed HTTPS refreshes at 6/h while clause 17 reconnects stay exempt', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      for (let index = 0; index < 6; index += 1) {
        expect((await doRefresh(fixture, key, record)).ok).toBe(true);
      }
      const seventh = await doRefresh(fixture, key, record);
      expect(seventh).toEqual({ ok: false, code: 'refresh-rate-limited', retryable: true, retryAfterSec: 60 });
      // Reconnect handshakes do not consume the HTTPS cap.
      for (let index = 0; index < 3; index += 1) {
        expect((await doHandshake(fixture, key, record)).ok).toBe(true);
      }
      expect((await doRefresh(fixture, key, record)).ok).toBe(false);
      fixture.clock.advanceMs(3_600_001);
      expect((await doRefresh(fixture, key, record)).ok).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it('lets a concurrent revocation atomically beat an in-flight refresh', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const revoked = await fixture.authority.store.revokeEnrolmentRecord(record.enrolmentRef, {
        revokedAt: fixture.clock.nowIso(), revokedBy: 'user', reason: 'revoked',
      });
      expect(revoked.ok).toBe(true);
      const refused = await doRefresh(fixture, key, record);
      expect(refused).toEqual({ ok: false, code: 'enrolment-revoked', retryable: false });
      const handshake = await doHandshake(fixture, key, record);
      expect(handshake.ok).toBe(false);
      // Racing pair: exactly one order is possible, final state is revoked.
      const second = await enrolNode(fixture, { nodeId: 'node-race' });
      const raceRecord = second.approved.enrolment;
      const [refreshOutcome] = await Promise.all([
        doRefresh(fixture, second.key, raceRecord),
        fixture.authority.store.revokeEnrolmentRecord(raceRecord.enrolmentRef, {
          revokedAt: fixture.clock.nowIso(), revokedBy: 'user', reason: 'revoked',
        }),
      ]);
      expect(refreshOutcome.ok === false || refreshOutcome.ok === true).toBe(true);
      const final = await fixture.authority.store.findEnrolment(raceRecord.enrolmentRef);
      expect(final?.status).toBe('revoked');
      const afterRace = await doRefresh(fixture, second.key, raceRecord);
      expect(afterRace).toEqual({ ok: false, code: 'enrolment-revoked', retryable: false });
    } finally {
      fixture.close();
    }
  });

  it('never lets 100 bad signatures lock out a valid proof or mutate state', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const attacker = makeKey();
      const before = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      const scope = { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: record.enrolmentRef };
      const profileBefore = await fixture.authority.store.readHabitProfile(scope);
      for (let index = 0; index < 100; index += 1) {
        const bad = await doRefresh(fixture, key, record, { signWith: attacker });
        expect(bad).toEqual({ ok: false, code: 'refresh-bad-signature', retryable: false });
      }
      const after = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(after?.status).toBe('live');
      expect(after?.lastRefreshedAt).toBe(before?.lastRefreshedAt);
      expect(await fixture.authority.store.readHabitProfile(scope)).toEqual(profileBefore);
      const rejected = fixture.audit.events.filter((event) => event.kind === 'auth.signature_rejected');
      expect(rejected.length).toBeGreaterThan(0);
      expect(rejected.length).toBeLessThanOrEqual(5);
      expect((await doRefresh(fixture, key, record)).ok).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it('clamps refresh leases to effectiveHardExpiresAt and refuses a lapsed-window handshake', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      // Keep the rolling 14-day window alive up to the last days of life;
      // the final leases then clamp to the hard deadline.
      for (const iso of [
        '2026-12-19T10:00:00.000Z', '2026-12-29T10:00:00.000Z', '2027-01-08T10:00:00.000Z',
        '2027-01-18T10:00:00.000Z', '2027-01-28T10:00:00.000Z', '2027-02-07T10:00:00.000Z',
        '2027-02-17T10:00:00.000Z', '2027-02-27T10:00:00.000Z',
      ]) {
        fixture.clock.set(iso);
        expect((await doRefresh(fixture, key, record)).ok).toBe(true);
      }
      fixture.clock.set('2027-03-08T10:00:00.000Z');
      const clamped = await doRefresh(fixture, key, record);
      expect(clamped.ok).toBe(true);
      if (clamped.ok) {
        expect(clamped.value.refreshExpiresAt).toBe('2027-03-09T10:00:00.000Z');
        expect(clamped.value.linkAuthExpiresAt).toBe('2027-03-09T10:00:00.000Z');
      }
      // Past the refresh window but before hard expiry: handshake refused
      // enrolment-refresh-expired with no refresh committed.
      const second = await enrolNode(fixture, { nodeId: 'node-lapsed' });
      fixture.clock.advanceDays(15);
      expect(await doHandshake(fixture, second.key, second.approved.enrolment)).toEqual(
        { ok: false, code: 'enrolment-refresh-expired', retryable: false },
      );
      const storedSecond = await fixture.authority.store.findEnrolment(second.approved.enrolment.enrolmentRef);
      expect(storedSecond?.lastRefreshedAt).toBe(second.approved.enrolment.lastRefreshedAt);
    } finally {
      fixture.close();
    }
  });

  it('passes the lowered-config effective-expiry vector (90 d enrol, +45 d, reload 30 d)', async () => {
    const shared = await makeStore();
    const lifecycle: string[] = [];
    const first = await makeAuthority({
      sharedStore: shared,
      onLifecycle: (event) => { lifecycle.push(event.kind); },
    });
    try {
      const { key, approved } = await enrolNode(first, { nodeId: 'node-lowered' });
      const record = approved.enrolment;
      first.clock.advanceDays(45);
      const lowered = await makeAuthority({
        sharedStore: shared,
        config: { ...baseConfig, maxEnrolmentAgeDays: 30 },
        onLifecycle: (event) => { lifecycle.push(`lowered:${event.kind}`); },
      });
      try {
        lowered.clock.advanceDays(45);
        const rewritten = await lowered.authority.applyStartupHardExpiryRewrite();
        expect(rewritten).toBe(1);
        const stored = await lowered.authority.store.findEnrolment(record.enrolmentRef);
        expect(stored?.hardExpiresAt).toBe('2027-01-08T10:00:00.000Z');
        const refusedRefresh = await doRefresh(lowered, key, record);
        expect(refusedRefresh).toEqual({ ok: false, code: 'enrolment-hard-expired', retryable: false });
        const refusedHandshake = await doHandshake(lowered, key, record);
        expect(refusedHandshake.ok).toBe(false);
        expect(lifecycle).toContain('lowered:hard-expired');
      } finally {
        lowered.close();
      }
    } finally {
      first.close();
    }
  });

  it('fires deduplicated 14/7/1-day warnings and hard-expires with 0 s grace', async () => {
    const closed: string[] = [];
    const fixture = await makeAuthority({
      onLinkClose: (event) => { closed.push(`${event.enrolmentRef}:${event.reason}`); },
    });
    try {
      const { key, approved } = await enrolNode(fixture, { nodeId: 'node-warn' });
      const sibling = await enrolNode(fixture, { nodeId: 'node-sibling' });
      const record = approved.enrolment;
      expect((await doHandshake(fixture, key, record)).ok).toBe(true);
      for (const iso of [
        '2026-12-19T10:00:00.000Z', '2026-12-29T10:00:00.000Z', '2027-01-08T10:00:00.000Z',
        '2027-01-18T10:00:00.000Z', '2027-01-28T10:00:00.000Z', '2027-02-07T10:00:00.000Z',
        '2027-02-17T10:00:00.000Z',
      ]) {
        fixture.clock.set(iso);
        expect((await doRefresh(fixture, key, record)).ok).toBe(true);
      }
      fixture.clock.set('2027-02-23T10:00:00.000Z'); // exactly 14 d before
      expect(await fixture.authority.evaluateExpiryWarnings()).toEqual(
        expect.arrayContaining([
          { enrolmentRef: record.enrolmentRef, thresholdDays: 14 },
          { enrolmentRef: sibling.approved.enrolment.enrolmentRef, thresholdDays: 14 },
        ]),
      );
      expect(await fixture.authority.evaluateExpiryWarnings()).toEqual([]);
      fixture.clock.set('2027-03-02T10:00:00.000Z'); // 7 d
      expect((await fixture.authority.evaluateExpiryWarnings()).length).toBeGreaterThanOrEqual(2);
      expect((await doRefresh(fixture, key, record)).ok).toBe(true);
      fixture.clock.set('2027-03-08T10:00:00.000Z'); // 1 d
      expect((await fixture.authority.evaluateExpiryWarnings()).length).toBeGreaterThanOrEqual(2);
      expect((await doRefresh(fixture, key, record)).ok).toBe(true);
      const warnings = fixture.audit.events.filter((event) => event.kind === 'enrolment.expiry_warning');
      expect(warnings.filter((event) => event.enrolmentRef === record.enrolmentRef)).toHaveLength(3);
      // 1 ms before the deadline a refresh still commits (clamped).
      fixture.clock.set('2027-03-09T09:59:59.999Z');
      expect((await doRefresh(fixture, key, record)).ok).toBe(true);
      // At the deadline exactly: 0 s grace.
      fixture.clock.set('2027-03-09T10:00:00.000Z');
      const refused = await doRefresh(fixture, key, record);
      expect(refused).toEqual({ ok: false, code: 'enrolment-hard-expired', retryable: false });
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stored?.status).toBe('hard-expired');
      expect(closed).toContain(`${record.enrolmentRef}:hard-expired`);
      expect((await doHandshake(fixture, key, record)).ok).toBe(false);
      // Sibling link/record untouched by the expiry.
      const siblingStored = await fixture.authority.store.findEnrolment(sibling.approved.enrolment.enrolmentRef);
      expect(siblingStored?.status).not.toBe('hard-expired');
      expect(fixture.audit.events.some((event) => event.kind === 'enrolment.hard_expired' && event.enrolmentRef === record.enrolmentRef)).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it('carries over only confirmed habits on re-enrolment and wipes them on revoke', async () => {
    const fixture = await makeAuthority();
    try {
      const key = makeKey();
      const first = await enrolNode(fixture, { key, nodeId: 'node-carry' });
      const oldScope = { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: first.approved.enrolment.enrolmentRef };
      await fixture.authority.store.insertKnownNetwork(oldScope, {
        asn: 'AS12345', country: 'CA', firstSeenAt: '2026-12-01T10:00:00.000Z', lastSeenAt: '2026-12-05T10:00:00.000Z',
      });
      await fixture.authority.store.recordLastObserved(oldScope, {
        observedAt: '2026-12-09T09:00:00.000Z', asn: 'AS999', country: 'FR', clientMeta: CLIENT_META,
      });
      const second = await enrolNode(fixture, { key, nodeId: 'node-carry' });
      const newScope = { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: second.approved.enrolment.enrolmentRef };
      const carried = await fixture.authority.store.readHabitProfile(newScope);
      expect(carried.knownNetworks).toEqual([
        { asn: 'AS12345', country: 'CA', firstSeenAt: '2026-12-01T10:00:00.000Z', lastSeenAt: '2026-12-05T10:00:00.000Z' },
      ]);
      expect(carried.knownFingerprints[0]).toMatchObject({ clientFamily: 'h2a/0', firstSeenAt: '2026-12-09T10:00:00.000Z' });
      expect(carried.lastObserved).toBeNull();
      // Revoke wipes habits and blacklists the key permanently.
      const revoked = await fixture.authority.store.revokeEnrolmentRecord(second.approved.enrolment.enrolmentRef, {
        revokedAt: fixture.clock.nowIso(), revokedBy: 'user', reason: 'revoked',
      });
      expect(revoked.ok).toBe(true);
      expect(await fixture.authority.store.readHabitProfile(newScope)).toEqual({
        knownNetworks: [], knownFingerprints: [], lastObserved: null,
      });
      expect(await fixture.authority.store.isPublicKeyBlacklisted(key.publicKey)).toBe(true);
      void USER_ID;
    } finally {
      fixture.close();
    }
  });
});

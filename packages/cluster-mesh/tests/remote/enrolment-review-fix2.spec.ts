// RM-E review fix round 2 (REVIEW-r2-deepseek): regression tests for
// the round-2 MAJOR and PARTIAL findings, each written RED before its
// fix. Frozen contract: WET-2.2 section 6 and section 7.7 Suites 8-9.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  BINDING,
  CLIENT_META,
  SESSION,
  USER_ID,
  doHandshake,
  doRefresh,
  enrolNode,
  makeAuthority,
  makeKey,
  mintProof,
} from './enrolment-testkit.js';
import {
  createEnrolmentStore,
  createPostgresEnrolmentAdapter,
  createSqliteEnrolmentAdapter,
  enrolRevokeInstanceTargetId,
  enrolRevokeTargetId,
  signEnrolmentPayload,
} from '../../src/node-enrolment/index.js';

describe('RM-E review fixes round 2: PostgreSQL DDL scope (MAJOR)', () => {
  const makeFakePool = (failOn?: string) => {
    const calls: string[] = [];
    let released = false;
    const client = {
      query: async (text: string) => {
        calls.push(`client:${text}`);
        if (failOn !== undefined && text.includes(failOn)) {
          throw Object.assign(new Error('ddl exploded'), { code: '42601' });
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => { released = true; },
    };
    return {
      calls,
      released: () => released,
      pool: {
        query: async (text: string) => {
          calls.push(`pool:${text}`);
          return { rows: [], rowCount: 0 };
        },
        connect: async () => {
          calls.push('connect');
          return client;
        },
      },
    };
  };

  it('runs DDL on a checked-out client and commits it there', async () => {
    const fake = makeFakePool();
    const adapter = createPostgresEnrolmentAdapter({ pool: fake.pool as never, schema: 'enrol' });
    await adapter.execDDL('CREATE TABLE IF NOT EXISTS t (x TEXT);');
    expect(fake.calls).toContain('connect');
    expect(fake.calls.some((call) => call.startsWith('pool:'))).toBe(false);
    expect(fake.calls.some((call) => call.includes('pg_advisory_xact_lock'))).toBe(true);
    expect(fake.calls.some((call) => call.includes('SET LOCAL search_path = "enrol"'))).toBe(true);
    expect(fake.calls).toContain('client:COMMIT');
    expect(fake.released()).toBe(true);
  });

  it('rolls back and releases the client when DDL fails', async () => {
    const fake = makeFakePool('BOOM');
    const adapter = createPostgresEnrolmentAdapter({ pool: fake.pool as never, schema: 'enrol' });
    await expect(adapter.execDDL('CREATE TABLE BOOM (x TEXT);')).rejects.toThrow(/ddl exploded/);
    expect(fake.calls).toContain('client:ROLLBACK');
    expect(fake.calls).not.toContain('client:COMMIT');
    expect(fake.released()).toBe(true);
  });

  it('quotes schema and table identifiers', async () => {
    const fake = makeFakePool();
    const adapter = createPostgresEnrolmentAdapter({ pool: fake.pool as never, schema: 'we"ird' });
    expect(adapter.qualify('cme_enrolments')).toBe('"we""ird"."cme_enrolments"');
    await adapter.execDDL('SELECT 1;');
    expect(fake.calls.some((call) => call.includes('SET LOCAL search_path = "we""ird"'))).toBe(true);
  });
});

describe('RM-E review fixes round 2: clause 23 challenge caps (PARTIAL)', () => {
  const binding = { meshId: BINDING.meshId, endpoint: BINDING.endpoint, tenantId: 'sentropic' };

  it('binds slotless handshake challenges to the 64 pre-auth bound', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const issue = () => fixture.authority.issueHandshakeChallenge(binding) as {
        nonce: string; serverTime: string;
      };
      const issued = Array.from({ length: 64 }, () => issue());
      expect(issued).toHaveLength(64);
      expect(() => issue()).toThrowError('handshake_busy');
      // Borrowed challenges hold real pre-auth capacity.
      expect(fixture.authority.acquirePreAuthSlot()).toBe(false);
      // The first live challenge was never evicted and still verifies;
      // consuming it frees its borrowed slot for new work.
      const authCore = {
        nonce: issued[0].nonce, meshId: BINDING.meshId, endpoint: BINDING.endpoint,
        tenantId: 'sentropic', serverTime: issued[0].serverTime, nodeId: record.nodeId,
        enrolmentRef: record.enrolmentRef, protocolVersions: ['trunk/1'],
        clientMeta: CLIENT_META, clientTime: fixture.clock.nowIso(),
      };
      expect((await fixture.authority.verifyLinkHandshake({
        enrolmentRef: record.enrolmentRef, authCore,
        sig: signEnrolmentPayload(key.privateKey, authCore),
      })).ok).toBe(true);
      expect(() => issue()).not.toThrow();
    } finally {
      fixture.close();
    }
  });

  it('uses socket-held pre-auth slots without double counting', async () => {
    const fixture = await makeAuthority();
    try {
      const issue = () => fixture.authority.issueHandshakeChallenge(binding);
      for (let index = 0; index < 64; index += 1) {
        expect(fixture.authority.acquirePreAuthSlot()).toBe(true);
      }
      for (let index = 0; index < 64; index += 1) {
        expect(() => issue()).not.toThrow();
      }
      expect(() => issue()).toThrowError('handshake_busy');
      for (let index = 0; index < 64; index += 1) {
        fixture.authority.releasePreAuthSlot();
      }
      // Live challenges still fill the table until their 60 s TTL ends.
      expect(() => issue()).toThrowError('handshake_busy');
      fixture.clock.advanceMs(61_000);
      expect(() => issue()).not.toThrow();
    } finally {
      fixture.close();
    }
  });
});

describe('RM-E review fixes round 2: anomaly clear state', () => {
  it('clears anomaly action and codes when step-up is confirmed', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      expect((await doRefresh(fixture, key, record, {
        clientMeta: { clientVersion: 'other/1.0.0', platform: 'linux', arch: 'x64' },
      })).ok).toBe(true);
      const pending = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(pending?.anomalyAction).toBe('step-up-2fa');
      expect(pending?.anomalySignalCodes).toEqual(['client.meta_change']);
      fixture.clock.advanceMs(1000);
      const confirmed = await fixture.authority.confirmAnomalyStepUp({
        enrolmentRef: record.enrolmentRef, session: SESSION,
        proof: await mintProof(fixture, {
          purpose: 'anomaly-step-up',
          targetId: `${record.enrolmentRef}:${pending?.stepUpChallengeId}`,
        }),
      });
      expect(confirmed.ok).toBe(true);
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stored?.status).toBe('live');
      expect(stored?.stepUpRequired).toBe(false);
      expect(stored?.anomalyAction ?? null).toBeNull();
      expect(stored?.anomalySignalCodes ?? null).toBeNull();
    } finally {
      fixture.close();
    }
  });
});

describe('RM-E review fixes round 2: day-1 workspace scope at admission', () => {
  it('refuses a shared workspace scope in admitLink', async () => {
    const fixture = await makeAuthority();
    try {
      const now = fixture.clock.nowIso();
      await fixture.authority.store.insertEnrolment({
        enrolmentRef: 'er-scope-admit', meshId: BINDING.meshId, endpoint: BINDING.endpoint,
        tenantId: 'sentropic', userId: USER_ID, nodeId: 'node-scope-admit',
        publicKey: makeKey().publicKey, fingerprint: 'AAAA-BBBB-CCCC-DDDD',
        deviceName: 'scope', usages: ['sessions.observe'], workspaceScope: 'shared-team',
        approval: { client: 'remote', acr: 'passkey-fresh', amr: ['hwk'], authTime: now, jti: 'jti-scope' },
        approvedAt: now, hardExpiresAt: '2027-03-09T10:00:00.000Z', lastRefreshedAt: now,
        refreshExpiresAt: '2026-12-23T10:00:00.000Z', linkAuthExpiresAt: '2026-12-10T10:00:00.000Z',
        status: 'live', stepUpRequired: false, instances: [],
      });
      expect(await fixture.authority.admitLink({
        meshId: BINDING.meshId, endpoint: BINDING.endpoint, tenantId: 'sentropic',
        userId: USER_ID, enrolmentRef: 'er-scope-admit', nodeId: 'node-scope-admit',
        usage: 'sessions.observe',
      })).toEqual({ ok: false, code: 'workspace-scope-refused' });
      // The personal scope still admits on the same authority.
      const { approved } = await enrolNode(fixture, { nodeId: 'node-personal-admit' });
      expect((await fixture.authority.admitLink({
        meshId: BINDING.meshId, endpoint: BINDING.endpoint, tenantId: 'sentropic',
        userId: USER_ID, enrolmentRef: approved.enrolment.enrolmentRef,
        nodeId: 'node-personal-admit', usage: 'sessions.observe',
      })).ok).toBe(true);
    } finally {
      fixture.close();
    }
  });
});

describe('RM-E review fixes round 2: authority sync image detail', () => {
  it('carries usages, scope and revocation detail for resume', async () => {
    const fixture = await makeAuthority();
    try {
      const { approved } = await enrolNode(fixture, {
        instances: [{ instanceId: 'inst-img', key: makeKey() }],
      });
      const enrolmentRef = approved.enrolment.enrolmentRef;
      const revokedAt = fixture.clock.nowIso();
      expect((await fixture.authority.revokeInstance({
        enrolmentRef, instanceId: 'inst-img', actorUserId: USER_ID, session: SESSION,
        proof: await mintProof(fixture, {
          purpose: 'enrol-revoke',
          targetId: enrolRevokeInstanceTargetId(enrolmentRef, 'inst-img'),
        }),
      })).ok).toBe(true);
      const image = await fixture.authority.buildAuthoritySyncImage({
        tenantId: 'sentropic', userId: USER_ID,
      });
      const entry = image.enrolments.find((candidate) => candidate.enrolmentRef === enrolmentRef);
      expect(entry?.usages).toEqual(['sessions.observe', 'sessions.operate']);
      expect(entry?.workspaceScope).toBe('personal');
      expect(entry?.instances).toEqual([{
        instanceId: 'inst-img', status: 'revoked', revokedAt, revokedBy: 'user',
      }]);
      expect((await fixture.authority.revokeRecord({
        enrolmentRef, actorUserId: USER_ID, session: SESSION,
        proof: await mintProof(fixture, {
          purpose: 'enrol-revoke', targetId: enrolRevokeTargetId(enrolmentRef),
        }),
      })).ok).toBe(true);
      const fresh = await fixture.authority.buildAuthoritySyncImage({
        tenantId: 'sentropic', userId: USER_ID,
      });
      const revoked = fresh.enrolments.find((candidate) => candidate.enrolmentRef === enrolmentRef);
      expect(revoked?.status).toBe('revoked');
      expect(revoked?.revokedAt).toBe(fixture.clock.nowIso());
      expect(revoked?.revokedBy).toBe('user');
    } finally {
      fixture.close();
    }
  });
});

describe('RM-E review fixes round 2: link bookkeeping leaks', () => {
  it('releases the per-record handshake queue after completion', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      expect((await doHandshake(fixture, key, record)).ok).toBe(true);
      expect((await doHandshake(fixture, key, record)).ok).toBe(true);
      const queues = (fixture.authority as unknown as {
        handshakeQueues: Map<string, unknown>;
      }).handshakeQueues;
      expect(queues.size).toBe(0);
    } finally {
      fixture.close();
    }
  });

  it('drops an already hard-expired stale link exactly once', async () => {
    const closes: string[] = [];
    const fixture = await makeAuthority({
      onLinkClose: (event) => { closes.push(event.reason); },
    });
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      expect((await doHandshake(fixture, key, record)).ok).toBe(true);
      // Simulate a hard-expiry transition that left registry residue.
      await fixture.authority.store.updateEnrolmentFields(record.enrolmentRef, {
        status: 'hard-expired',
      });
      fixture.clock.advanceDays(91);
      expect(await fixture.authority.closeStaleLinks()).toBe(1);
      expect(fixture.authority.liveLink(record.enrolmentRef)).toBeUndefined();
      expect(await fixture.authority.closeStaleLinks()).toBe(0);
      // The transition already owned its close signal; none repeats.
      expect(closes).toEqual([]);
    } finally {
      fixture.close();
    }
  });
});

describe('RM-E review fixes round 2: schema version probe', () => {
  const metaFailingStore = (thrown: unknown) => {
    const adapter: Record<string, unknown> = {
      all: async () => { throw thrown; },
      run: async () => ({ changes: 1 }),
      execDDL: async () => undefined,
      qualify: (table: string) => table,
      isUniqueViolation: () => false,
    };
    adapter.withTransaction = async (operation: (session: unknown) => Promise<unknown>) => operation(adapter);
    return createEnrolmentStore(adapter as never, {});
  };

  it('surfaces unknown-database and undefined-column errors as failures', async () => {
    const unknownDb = Object.assign(new Error('database "app" does not exist'), { code: '3D000' });
    await expect(metaFailingStore(unknownDb).applySchema()).rejects.toThrow(/does not exist/);
    const badColumn = Object.assign(new Error('column "value" does not exist'), { code: '42703' });
    await expect(metaFailingStore(badColumn).applySchema()).rejects.toThrow(/does not exist/);
  });

  it('still reads a missing meta table as a fresh database', async () => {
    const pgMissing = Object.assign(
      new Error('relation "cme_schema_meta" does not exist'), { code: '42P01' },
    );
    await expect(metaFailingStore(pgMissing).applySchema()).resolves.toBeUndefined();
    await expect(metaFailingStore(new Error('no such table: cme_schema_meta')).applySchema())
      .resolves.toBeUndefined();
  });
});

describe('RM-E review fixes round 2: hard-expiry rewrite revision', () => {
  it('advances the clause 19 revision when hard expiry is rewritten', async () => {
    const database = new DatabaseSync(':memory:');
    try {
      const store = createEnrolmentStore(createSqliteEnrolmentAdapter(database), {});
      await store.applySchema();
      await store.bootstrapTenant({
        meshId: 'remote-prod', tenantId: 'sentropic', subjectUserId: USER_ID,
        nowIso: '2026-12-09T10:00:00.000Z', personalWorkspaceId: `personal:${USER_ID}`,
      });
      const now = '2026-12-09T10:00:00.000Z';
      await store.insertEnrolment({
        enrolmentRef: 'er-rev2', meshId: 'remote-prod', endpoint: BINDING.endpoint,
        tenantId: 'sentropic', userId: USER_ID, nodeId: 'node-rev2',
        publicKey: makeKey().publicKey, fingerprint: 'AAAA-BBBB-CCCC-DDDD',
        deviceName: 'rev2', usages: ['sessions.observe'], workspaceScope: 'personal',
        approval: { client: 'remote', acr: 'passkey-fresh', amr: ['hwk'], authTime: now, jti: 'jti-rev2' },
        approvedAt: now, hardExpiresAt: '2027-03-09T10:00:00.000Z', lastRefreshedAt: now,
        refreshExpiresAt: '2026-12-23T10:00:00.000Z', linkAuthExpiresAt: '2026-12-10T10:00:00.000Z',
        status: 'live', stepUpRequired: false, instances: [],
      });
      const before = await store.readStateRevision('remote-prod', 'sentropic');
      await store.updateEnrolmentFields('er-rev2', { hardExpiresAt: '2027-01-08T10:00:00.000Z' });
      expect(await store.readStateRevision('remote-prod', 'sentropic')).toBe(before + 1);
      await store.updateEnrolmentFields('er-rev2', { lastRefreshedAt: '2026-12-09T11:00:00.000Z' });
      expect(await store.readStateRevision('remote-prod', 'sentropic')).toBe(before + 1);
    } finally {
      database.close();
    }
  });
});

describe('RM-E review fixes round 2: batched instance reads', () => {
  it('lists enrolments with one instance query, not one per row', async () => {
    const database = new DatabaseSync(':memory:');
    try {
      const inner = createSqliteEnrolmentAdapter(database);
      let instanceQueries = 0;
      const counting = (session: { all: typeof inner.all; run: typeof inner.run }) => ({
        all: async (sql: string, params?: readonly unknown[]) => {
          if (sql.includes('enrolment_instances')) instanceQueries += 1;
          return session.all(sql, params);
        },
        run: (sql: string, params?: readonly unknown[]) => session.run(sql, params),
      });
      const adapter = {
        ...counting(inner),
        execDDL: (sql: string) => inner.execDDL(sql),
        withTransaction: (operation: (session: unknown) => Promise<unknown>) =>
          inner.withTransaction((session) => operation(counting(session))),
        qualify: (table: string) => inner.qualify(table),
        isUniqueViolation: (error: unknown) => inner.isUniqueViolation(error),
      };
      const store = createEnrolmentStore(adapter as never, {});
      await store.applySchema();
      await store.bootstrapTenant({
        meshId: 'remote-prod', tenantId: 'sentropic', subjectUserId: USER_ID,
        nowIso: '2026-12-09T10:00:00.000Z', personalWorkspaceId: `personal:${USER_ID}`,
      });
      const now = '2026-12-09T10:00:00.000Z';
      for (const index of [1, 2, 3]) {
        const key = makeKey();
        await store.insertEnrolment({
          enrolmentRef: `er-batch-${index}`, meshId: 'remote-prod', endpoint: BINDING.endpoint,
          tenantId: 'sentropic', userId: USER_ID, nodeId: `node-batch-${index}`,
          publicKey: key.publicKey, fingerprint: 'AAAA-BBBB-CCCC-DDDD',
          deviceName: 'batch', usages: ['sessions.observe'], workspaceScope: 'personal',
          approval: { client: 'remote', acr: 'passkey-fresh', amr: ['hwk'], authTime: now, jti: `jti-batch-${index}` },
          approvedAt: now, hardExpiresAt: '2027-03-09T10:00:00.000Z', lastRefreshedAt: now,
          refreshExpiresAt: '2026-12-23T10:00:00.000Z', linkAuthExpiresAt: '2026-12-10T10:00:00.000Z',
          status: 'live', stepUpRequired: false,
          instances: [{
            instanceId: `inst-batch-${index}`, instancePublicKey: makeKey().publicKey,
            instanceFingerprint: 'EEEE-FFFF-GGGG-HHHH', boundAt: now,
          }],
        });
      }
      instanceQueries = 0;
      const listed = await store.listNonRevokedEnrolments();
      expect(listed.map((record) => record.enrolmentRef))
        .toEqual(['er-batch-1', 'er-batch-2', 'er-batch-3']);
      expect(listed.map((record) => record.instances.map((entry) => entry.instanceId)))
        .toEqual([['inst-batch-1'], ['inst-batch-2'], ['inst-batch-3']]);
      expect(instanceQueries).toBe(1);
      instanceQueries = 0;
      const forUser = await store.listEnrolmentsForUser('remote-prod', 'sentropic', USER_ID);
      expect(forUser).toHaveLength(3);
      expect(instanceQueries).toBe(1);
    } finally {
      database.close();
    }
  });
});

// N2 disposition is spec-conflict (frozen spec line 432): with no
// current link, confirmation releases nothing and the next verified
// handshake is classified normally. These tests pin that contract
// and the releasing case the same paragraph defines.
describe('RM-E review fixes round 2: step-up release contract (spec pin)', () => {
  const raisedMeta = { clientVersion: 'other/1.0.0', platform: 'linux', arch: 'x64' } as const;

  const confirmPending = async (
    fixture: Awaited<ReturnType<typeof makeAuthority>>,
    enrolmentRef: string,
  ) => {
    const pending = await fixture.authority.store.findEnrolment(enrolmentRef);
    fixture.clock.advanceMs(1000);
    return fixture.authority.confirmAnomalyStepUp({
      enrolmentRef, session: SESSION, heldAction: 'sessions.operate',
      proof: await mintProof(fixture, {
        purpose: 'anomaly-step-up',
        targetId: `${enrolmentRef}:${pending?.stepUpChallengeId}`,
      }),
    });
  };

  it('releases nothing without a current link, then classifies the next handshake', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      expect((await doRefresh(fixture, key, record, { clientMeta: raisedMeta })).ok).toBe(true);
      const confirmed = await confirmPending(fixture, record.enrolmentRef);
      expect(confirmed).toEqual({
        ok: true, value: { cleared: true, heldActionReleased: false, freshStepUp: false },
      });
      // The promoted tuple is confirmed, so the next handshake with
      // it classifies clear and operate admits again.
      expect((await doHandshake(fixture, key, record, { clientMeta: raisedMeta })).ok).toBe(true);
      expect((await fixture.authority.admitLink({
        meshId: BINDING.meshId, endpoint: BINDING.endpoint, tenantId: 'sentropic',
        userId: USER_ID, enrolmentRef: record.enrolmentRef, nodeId: record.nodeId,
        usage: 'sessions.operate',
      })).ok).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it('releases a refresh-sourced fence when the current link re-classifies clear', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      expect((await doHandshake(fixture, key, record)).ok).toBe(true);
      expect((await doRefresh(fixture, key, record, { clientMeta: raisedMeta })).ok).toBe(true);
      const pending = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(pending?.stepUpSnapshot?.source).toBe('refresh');
      const confirmed = await confirmPending(fixture, record.enrolmentRef);
      expect(confirmed).toEqual({
        ok: true, value: { cleared: true, heldActionReleased: true, freshStepUp: false },
      });
    } finally {
      fixture.close();
    }
  });
});

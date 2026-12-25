// RM-E review fix round 1 (REVIEW-src-r1): regression tests for the
// BLOCKER and MAJOR findings, each written RED before its fix. Frozen
// contract: WET-2.2 section 6 and section 7.7 Suites 8-9.
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import {
  BINDING,
  CLIENT_META,
  SESSION,
  USER_ID,
  doHandshake,
  doRefresh,
  enrolNode,
  makeAssurance,
  makeAuthority,
  makeKey,
  makeProof,
  makeStore,
  mintProof,
  openCeremony,
  type TestKey,
} from './enrolment-testkit.js';
import { DatabaseSync } from 'node:sqlite';
import {
  createEnrolmentStore,
  createPostgresEnrolmentAdapter,
  createSqliteEnrolmentAdapter,
  enrolRevokeTargetId,
  signEnrolmentPayload,
} from '../../src/node-enrolment/index.js';

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const spkiBase64Of = (key: TestKey): string =>
  Buffer.concat([SPKI_PREFIX, Buffer.from(key.publicKey, 'base64')]).toString('base64');

describe('RM-E review fixes: canonical blacklist keys (BLOCKER)', () => {
  it('refuses re-enrolment of a revoked key presented in SPKI encoding', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture, { nodeId: 'node-bl' });
      const record = approved.enrolment;
      expect((await fixture.authority.revokeRecord({
        enrolmentRef: record.enrolmentRef, actorUserId: USER_ID, session: SESSION,
        proof: await mintProof(fixture, {
          purpose: 'enrol-revoke', targetId: enrolRevokeTargetId(record.enrolmentRef),
        }),
      })).ok).toBe(true);
      expect(await fixture.authority.store.isPublicKeyBlacklisted(key.publicKey)).toBe(true);
      // The same key in SPKI DER base64 must hit the same blacklist entry.
      expect(await fixture.authority.store.isPublicKeyBlacklisted(spkiBase64Of(key))).toBe(true);
      const core = {
        meshId: 'remote-prod',
        endpoint: 'wss://remote.sent-tech.ca/trunk/v1',
        tenantId: 'sentropic',
        userId: USER_ID,
        nodeId: 'node-bl-2',
        publicKey: spkiBase64Of(key),
        deviceName: 'work-laptop',
        clientMeta: CLIENT_META,
        usages: ['sessions.observe'] as const,
        workspaceScope: 'personal',
        instances: [],
      };
      const reopened = await fixture.authority.openCeremony({
        ...core,
        sig: signEnrolmentPayload(key.privateKey, fixture.authority.ceremonyOpenPayload(core)),
      });
      expect(reopened).toEqual({ ok: false, code: 'public-key-revoked' });
    } finally {
      fixture.close();
    }
  });
});

describe('RM-E review fixes: step-up proof shape (BLOCKER)', () => {
  it('rejects malformed proofs instead of trusting client JSON fields', async () => {
    const fixture = await makeAuthority();
    try {
      const key = makeKey();
      const opened = await openCeremony(fixture, { key, nodeId: 'node-proof' });
      const approve = (proof: unknown) => fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION,
        proof: proof as never,
      });
      const valid = makeProof(fixture, { targetId: opened.ceremonyRef });
      // The previous synthetic shape carried its own assurance; the canonical
      // record carries none, so the extra fields are refused, never dropped.
      expect(await approve({
        ...valid, acr: 'passkey-fresh', amr: ['hwk', 'user', 'mfa'],
      })).toEqual({ ok: false, code: 'step-up-proof-invalid' });
      const { jti: _omit, ...missingJti } = valid;
      expect(await approve(missingJti)).toEqual({ ok: false, code: 'step-up-proof-invalid' });
      expect(await approve({ ...valid, authTime: fixture.clock.nowIso() }))
        .toEqual({ ok: false, code: 'step-up-proof-invalid' });
      expect(await approve({ ...valid, expiresAt: 1.5 }))
        .toEqual({ ok: false, code: 'step-up-proof-invalid' });
      expect(await approve({ ...valid, injected: true }))
        .toEqual({ ok: false, code: 'step-up-proof-invalid' });
      // Nothing was enrolled by any malformed proof.
      expect(await fixture.authority.store.findEnrolmentByTuple({
        meshId: 'remote-prod', tenantId: 'sentropic', userId: USER_ID, nodeId: 'node-proof',
      })).toBeNull();
    } finally {
      fixture.close();
    }
  });

  it('stores server-minted proofs keyed by jti and sweeps them at expiry', async () => {
    const fixture = await makeAuthority();
    try {
      const store = fixture.authority.store;
      const minted = {
        jti: 'jti-minted-1', purpose: 'enrol-approve', targetId: 'cerem_x',
        siteSessionId: SESSION.siteSessionId, userId: USER_ID,
        client: 'sentropic-remote', tenantId: 'sentropic',
        acr: 'urn:sentropic:loa:passkey-fresh', amr: ['hwk', 'user', 'mfa'],
        authTime: fixture.clock.nowIso(), stepUpIssuedAt: fixture.clock.nowIso(),
        expiresAt: '2026-12-09T10:10:00.000Z',
      };
      expect(await store.findMintedStepUpProof('jti-minted-1')).toBeNull();
      expect(await store.registerMintedStepUpProof(minted)).toEqual({ ok: true });
      expect(await store.registerMintedStepUpProof(minted))
        .toEqual({ ok: false, code: 'step-up-proof-duplicate-jti' });
      expect(await store.findMintedStepUpProof('jti-minted-1')).toEqual(minted);
      expect(await store.sweepExpiredMintedStepUpProofs('2026-12-09T10:09:00.000Z')).toBe(0);
      expect(await store.sweepExpiredMintedStepUpProofs('2026-12-09T10:10:01.000Z')).toBe(1);
      expect(await store.findMintedStepUpProof('jti-minted-1')).toBeNull();
    } finally {
      fixture.close();
    }
  });

  it('refuses a well-shaped proof that no server minted, then accepts the minted one', async () => {
    const fixture = await makeAuthority();
    try {
      const key = makeKey();
      const opened = await openCeremony(fixture, { key, nodeId: 'node-mint' });
      const forged = makeProof(fixture, { targetId: opened.ceremonyRef, jti: 'jti-forged-mint' });
      expect(await fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof: forged,
      })).toEqual({ ok: false, code: 'step-up-proof-unregistered' });
      const minted = makeProof(fixture, { targetId: opened.ceremonyRef, jti: 'jti-real-mint' });
      expect(await fixture.authority.registerMintedStepUpProof({
        proof: minted, assurance: makeAssurance(), issuedAt: fixture.clock.nowIso(),
      })).toEqual({ ok: true, value: { registered: true } });
      // A tampered copy of the minted proof does not match the minted row; a
      // tampered RP client is refused earlier, by the configured binding.
      expect(await fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION,
        proof: { ...minted, client: 'some-other-client' },
      })).toEqual({ ok: false, code: 'step-up-client-mismatch' });
      // An independently valid copy that disagrees with the persisted minted
      // row on a non-client field is refused as unregistered (review N11):
      // equality is checked against the server record, not the copy itself.
      expect(await fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION,
        proof: { ...minted, expiresAt: minted.expiresAt + 60_000 },
      })).toEqual({ ok: false, code: 'step-up-proof-unregistered' });
      const approved = await fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION, proof: minted,
      });
      expect(approved.ok).toBe(true);
    } finally {
      fixture.close();
    }
  });
});

describe('RM-E review fixes: clause 17 server displacement probe (BLOCKER)', () => {
  it('ignores a caller-claimed pong and supersedes without revoking', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      expect((await doHandshake(fixture, key, record)).ok).toBe(true);
      const claimed = 'a'.repeat(22);
      const second = await doHandshake(fixture, key, record, {
        displacement: { probeId: claimed, pongProbeId: claimed, pongAfterNewSocketOpened: true },
      });
      expect(second.ok).toBe(true);
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stored?.status).toBe('live');
    } finally {
      fixture.close();
    }
  });

  it('revokes only when the prior link answers the server probeId', async () => {
    const probed: string[] = [];
    const fixture = await makeAuthority({
      onDisplacementProbe: async (event) => {
        probed.push(event.probeId);
        return event.probeId;
      },
    });
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      expect((await doHandshake(fixture, key, record)).ok).toBe(true);
      const second = await doHandshake(fixture, key, record);
      expect(second).toEqual({ ok: false, code: 'proven-custody', retryable: false });
      expect(probed).toHaveLength(1);
      expect(probed[0]).toMatch(/^[A-Za-z0-9_-]{22}$/);
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stored?.status).toBe('revoked');
      expect(stored?.revokedBy).toBe('anomaly-engine');
    } finally {
      fixture.close();
    }
  });

  it('closes only the prior generation on supersede', async () => {
    const closes: Array<{ reason: string; generation?: number }> = [];
    const fixture = await makeAuthority({
      onLinkClose: (event) => {
        closes.push({ reason: event.reason, generation: (event as { generation?: number }).generation });
      },
    });
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      expect((await doHandshake(fixture, key, record)).ok).toBe(true);
      expect((await doHandshake(fixture, key, record)).ok).toBe(true);
      expect(closes).toEqual([{ reason: 'superseded', generation: 1 }]);
      expect(fixture.authority.liveLink(record.enrolmentRef)?.generation).toBe(2);
    } finally {
      fixture.close();
    }
  });

  it('treats a wrong pong and a silent prior link as not proven', async () => {
    for (const answer of ['wrong-probe-id-value22', null] as const) {
      const fixture = await makeAuthority({
        displacementProbeTimeoutMs: 25,
        onDisplacementProbe: async () => answer,
      });
      try {
        const { key, approved } = await enrolNode(fixture);
        const record = approved.enrolment;
        expect((await doHandshake(fixture, key, record)).ok).toBe(true);
        expect((await doHandshake(fixture, key, record)).ok).toBe(true);
        const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
        expect(stored?.status).toBe('live');
      } finally {
        fixture.close();
      }
    }
  });
});

describe('RM-E review fixes: habit reset fence and admission usage (MAJOR)', () => {
  it('refuses habit reset while a step-up fence is pending', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      expect((await doRefresh(fixture, key, record, {
        clientMeta: { clientVersion: 'other/1.0.0', platform: 'linux', arch: 'x64' },
      })).ok).toBe(true);
      const pending = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(pending?.stepUpRequired).toBe(true);
      expect(await fixture.authority.resetHabits({
        enrolmentRef: record.enrolmentRef, session: SESSION,
      })).toEqual({ ok: false, code: 'step-up-required' });
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stored?.stepUpRequired).toBe(true);
      expect(stored?.stepUpSnapshot).toBeTruthy();
    } finally {
      fixture.close();
    }
  });

  it('requires an explicit usage at admission and binds it to its client', async () => {
    const fixture = await makeAuthority();
    try {
      const { approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const base = {
        meshId: BINDING.meshId, endpoint: BINDING.endpoint, tenantId: 'sentropic',
        userId: USER_ID, enrolmentRef: record.enrolmentRef, nodeId: record.nodeId,
      };
      expect(await fixture.authority.admitLink({ ...base } as never))
        .toEqual({ ok: false, code: 'usage-required' });
      expect(await fixture.authority.admitLink({ ...base, usage: 'artifacts.publish' }))
        .toEqual({ ok: false, code: 'usage-client-mismatch' });
      expect((await fixture.authority.admitLink({ ...base, usage: 'sessions.observe' })).ok).toBe(true);
    } finally {
      fixture.close();
    }
  });
});

describe('RM-E review fixes: verified revocation roles (MAJOR)', () => {
  it('resolves roles from membership and never records a claimed role', async () => {
    const shared = await makeStore();
    const fixture = await makeAuthority({ sharedStore: shared });
    try {
      const addMember = (userId: string, role: string) => shared.database.prepare(
        'INSERT INTO cme_tenant_members (mesh_id, tenant_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run('remote-prod', 'sentropic', userId, role, fixture.clock.nowIso());
      addMember('org-1', 'org-admin');
      addMember('admin-2', 'tenant-admin');
      const { approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const target = enrolRevokeTargetId(record.enrolmentRef);
      const revokeAs = (actorUserId: string, over: Record<string, unknown> = {}) =>
        fixture.authority.revokeRecord({
          enrolmentRef: record.enrolmentRef, actorUserId,
          session: {
            userId: actorUserId, siteSessionId: SESSION.siteSessionId, assurance: SESSION.assurance,
          },
          ...over,
        } as never);
      // An org-admin claiming tenant-admin is not a tenant-admin.
      expect(await revokeAs('org-1', {
        actorRole: 'tenant-admin',
        proof: await mintProof(fixture, {
          purpose: 'enrol-revoke', targetId: target, userId: 'org-1',
        }),
      })).toEqual({ ok: false, code: 'revoke-not-authorized' });
      // Day-1 organisations are schema-only (clause 16): no org revoke.
      expect(await revokeAs('org-1', {
        actorRole: 'org-admin',
        proof: await mintProof(fixture, {
          purpose: 'enrol-revoke', targetId: target, userId: 'org-1',
        }),
      })).toEqual({ ok: false, code: 'revoke-not-authorized' });
      // A caller-asserted workspace id without ownership proves nothing.
      expect(await revokeAs('user-2', {
        actorRole: 'workspace-admin', actorWorkspaceId: record.workspaceScope,
        proof: await mintProof(fixture, {
          purpose: 'enrol-revoke', targetId: target, userId: 'user-2',
        }),
      })).toEqual({ ok: false, code: 'revoke-not-authorized' });
      // A verified tenant-admin revokes and is recorded as such.
      expect((await revokeAs('admin-2', {
        actorRole: 'tenant-admin',
        proof: await mintProof(fixture, {
          purpose: 'enrol-revoke', targetId: target, userId: 'admin-2',
        }),
      })).ok).toBe(true);
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stored?.revokedBy).toBe('tenant-admin');
    } finally {
      fixture.close();
    }
  });

  it('grants exactly the clause-16 actors and never infers a role', async () => {
    const shared = await makeStore();
    const fixture = await makeAuthority({ sharedStore: shared });
    try {
      shared.database.prepare(
        'INSERT INTO cme_tenant_members (mesh_id, tenant_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run('remote-prod', 'sentropic', 'admin-2', 'tenant-admin', fixture.clock.nowIso());
      const enrol = async (nodeId: string) => {
        const { key, approved } = await enrolNode(fixture, { nodeId });
        const record = approved.enrolment;
        return { key, record, target: enrolRevokeTargetId(record.enrolmentRef) };
      };
      const revoke = async (
        subject: { record: { enrolmentRef: string; workspaceScope: string }; target: string },
        actorUserId: string,
        over: Record<string, unknown> = {},
      ) => fixture.authority.revokeRecord({
        enrolmentRef: subject.record.enrolmentRef,
        actorUserId,
        session: { userId: actorUserId, siteSessionId: SESSION.siteSessionId, assurance: SESSION.assurance },
        proof: await mintProof(fixture, {
          purpose: 'enrol-revoke', targetId: subject.target, userId: actorUserId,
        }),
        ...over,
      } as never);
      const first = await enrol('node-clause16-a');
      // A verified tenant-admin who does not claim the role is a plain user:
      // membership is never read as a claim.
      expect(await revoke(first, 'admin-2'))
        .toEqual({ ok: false, code: 'revoke-not-authorized' });
      // The same member with the verified role has clause-16 authority.
      expect((await revoke(first, 'admin-2', { actorRole: 'tenant-admin' })).ok).toBe(true);
      // A workspace-administrator claim on someone else's personal workspace is
      // refused: day-1 workspace levels are schema-only, so only the owner of
      // the record's own personal workspace can carry that role.
      const second = await enrol('node-clause16-b');
      expect(await revoke(second, 'admin-2', {
        actorRole: 'workspace-admin', actorWorkspaceId: second.record.workspaceScope,
      })).toEqual({ ok: false, code: 'revoke-not-authorized' });
      // The record's own user keeps the owner path with no role claimed.
      expect((await revoke(second, USER_ID)).ok).toBe(true);
      expect((await fixture.authority.store.findEnrolment(second.record.enrolmentRef))?.revokedBy)
        .toBe('user');
    } finally {
      fixture.close();
    }
  });
});

describe('RM-E review fixes: adapter transaction isolation (MAJOR)', () => {
  it('keeps a concurrent SQLite write out of an open transaction rollback', async () => {
    const database = new DatabaseSync(':memory:');
    try {
      const store = createEnrolmentStore(createSqliteEnrolmentAdapter(database), {});
      await store.applySchema();
      await store.insertCeremony({
        ceremonyRef: 'cerem_iso', meshId: 'remote-prod',
        endpoint: 'wss://remote.sent-tech.ca/trunk/v1', tenantId: 'sentropic',
        userId: USER_ID, nodeId: 'node-iso', publicKey: makeKey().publicKey,
        fingerprint: 'AAAA-BBBB-CCCC-DDDD', deviceName: 'iso',
        clientMeta: CLIENT_META, requestedUsages: ['sessions.observe'],
        workspaceScope: 'personal', instances: [], codeHash: 'ab'.repeat(32),
        createdAt: '2026-12-09T10:00:00.000Z', expiresAt: '2026-12-09T10:10:00.000Z',
        pollNonce: 'nonce-before',
      });
      let releaseGate = (): void => undefined;
      const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
      const rollingBack = store.transaction(async () => {
        await gate;
        throw new Error('rollback-now');
      }).catch((error: Error) => error.message);
      // Let BEGIN IMMEDIATE open before the outside write is issued.
      await new Promise((resolve) => { setImmediate(resolve); });
      const outsideWrite = store.setCeremonyPollNonce('cerem_iso', 'nonce-after');
      releaseGate();
      expect(await rollingBack).toBe('rollback-now');
      await outsideWrite;
      const ceremony = await store.findCeremony('cerem_iso');
      expect(ceremony?.pollNonce).toBe('nonce-after');
    } finally {
      database.close();
    }
  });

  it('never runs a second PostgreSQL adapter on the first adapter client', async () => {
    const makeFakePool = (label: string) => {
      const calls: string[] = [];
      const client = {
        query: async (text: string) => {
          calls.push(`${label}-client:${text}`);
          return { rows: [], rowCount: 0 };
        },
        release: () => undefined,
      };
      return {
        calls,
        pool: {
          query: async (text: string) => {
            calls.push(`${label}-pool:${text}`);
            return { rows: [], rowCount: 0 };
          },
          connect: async () => {
            calls.push(`${label}-connect`);
            return client;
          },
        },
      };
    };
    const fakeA = makeFakePool('A');
    const fakeB = makeFakePool('B');
    const adapterA = createPostgresEnrolmentAdapter({ pool: fakeA.pool as never, schema: 'a' });
    const adapterB = createPostgresEnrolmentAdapter({ pool: fakeB.pool as never, schema: 'b' });
    await adapterA.withTransaction(async (sessionA) => {
      await sessionA.run('SELECT a-work');
      await adapterB.withTransaction(async (sessionB) => {
        await sessionB.run('SELECT b-work');
      });
    });
    expect(fakeB.calls).toContain('B-connect');
    expect(fakeB.calls.some((call) => call.includes('b-work'))).toBe(true);
    expect(fakeA.calls.some((call) => call.includes('b-work'))).toBe(false);
    await adapterB.execDDL('CREATE TABLE IF NOT EXISTS t (x TEXT);');
    expect(fakeB.calls.some((call) => call.includes('pg_advisory_xact_lock'))).toBe(true);
  });

  it('classifies a raced unique violation without an aborted-transaction error', async () => {
    // PostgreSQL semantics: after a unique violation the transaction
    // is aborted (25P02) until ROLLBACK TO SAVEPOINT.
    let aborted = false;
    const guard = (sql: string): void => {
      if (sql.startsWith('ROLLBACK TO SAVEPOINT')) {
        aborted = false;
        return;
      }
      if (sql.startsWith('SAVEPOINT') || sql.startsWith('RELEASE SAVEPOINT')) {
        return;
      }
      if (aborted) {
        throw Object.assign(new Error('current transaction is aborted'), { code: '25P02' });
      }
    };
    const session = {
      all: async (sql: string) => {
        guard(sql);
        return [];
      },
      run: async (sql: string) => {
        guard(sql);
        if (sql.startsWith('INSERT INTO') && sql.includes('enrolments')) {
          aborted = true;
          throw Object.assign(new Error('duplicate key'), { code: '23505' });
        }
        return { changes: 1 };
      },
    };
    const adapter = {
      ...session,
      execDDL: async () => undefined,
      withTransaction: async (operation: (s: typeof session) => Promise<unknown>) => operation(session),
      qualify: (table: string) => table,
      isUniqueViolation: (error: unknown) =>
        (error as { code?: string } | null)?.code === '23505',
    };
    const store = createEnrolmentStore(adapter as never, {});
    const key = makeKey();
    const now = '2026-12-09T10:00:00.000Z';
    const result = await store.insertEnrolment({
      enrolmentRef: 'er-race', meshId: 'remote-prod',
      endpoint: 'wss://remote.sent-tech.ca/trunk/v1', tenantId: 'sentropic',
      userId: USER_ID, nodeId: 'node-race', publicKey: key.publicKey,
      fingerprint: 'AAAA-BBBB-CCCC-DDDD', deviceName: 'race',
      usages: ['sessions.observe'], workspaceScope: 'personal',
      approval: { client: 'remote', acr: 'passkey-fresh', amr: ['hwk'], authTime: now, jti: 'jti-race' },
      approvedAt: now, hardExpiresAt: '2027-03-09T10:00:00.000Z', lastRefreshedAt: now,
      refreshExpiresAt: '2026-12-23T10:00:00.000Z', linkAuthExpiresAt: '2026-12-10T10:00:00.000Z',
      status: 'live', stepUpRequired: false, instances: [],
    });
    expect(result).toEqual({ ok: false, code: 'duplicate-tuple' });
  });
});

describe('RM-E review fixes: trusted client IP and habit retention (MAJOR)', () => {
  it('takes the proxy-appended address, never the forged XFF prefix', async () => {
    const { resolveTrustedClientIp } = await import('../../src/node-enrolment/index.js');
    // 8.8.8.8 is a client-forged prefix; 203.0.113.5 was appended by
    // the trusted peer that directly connected to the app.
    expect(resolveTrustedClientIp('198.51.100.9', '8.8.8.8, 203.0.113.5', ['198.51.100.0/24']))
      .toEqual({ mode: 'trusted-proxy', ip: '203.0.113.5' });
    expect(resolveTrustedClientIp(
      '198.51.100.9', '8.8.8.8, 203.0.113.5, 198.51.100.1', ['198.51.100.0/24'],
    )).toEqual({ mode: 'trusted-proxy', ip: '203.0.113.5' });
    // A chain of only trusted proxies names no client: fail closed.
    expect(resolveTrustedClientIp('198.51.100.9', '198.51.100.7', ['198.51.100.0/24']))
      .toEqual({ mode: 'unavailable' });
  });

  it('purges stale lastObserved and unrenewed hard-expired profiles', async () => {
    const database = new DatabaseSync(':memory:');
    try {
      const store = createEnrolmentStore(createSqliteEnrolmentAdapter(database), {});
      await store.applySchema();
      const key = makeKey();
      const now = '2026-12-09T10:00:00.000Z';
      await store.insertEnrolment({
        enrolmentRef: 'er-purge', meshId: 'remote-prod',
        endpoint: 'wss://remote.sent-tech.ca/trunk/v1', tenantId: 'sentropic',
        userId: USER_ID, nodeId: 'node-purge', publicKey: key.publicKey,
        fingerprint: 'AAAA-BBBB-CCCC-DDDD', deviceName: 'purge',
        usages: ['sessions.observe'], workspaceScope: 'personal',
        approval: { client: 'remote', acr: 'passkey-fresh', amr: ['hwk'], authTime: now, jti: 'jti-purge' },
        approvedAt: now, hardExpiresAt: '2027-03-09T10:00:00.000Z', lastRefreshedAt: now,
        refreshExpiresAt: '2026-12-23T10:00:00.000Z', linkAuthExpiresAt: '2026-12-10T10:00:00.000Z',
        status: 'hard-expired', stepUpRequired: false, instances: [],
      });
      const scope = { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: 'er-purge' };
      await store.insertKnownNetwork(scope, {
        asn: 'AS64500', country: 'CA', firstSeenAt: now, lastSeenAt: now,
      });
      await store.recordLastObserved(scope, {
        observedAt: now, asn: 'AS64500', country: 'CA', clientMeta: CLIENT_META,
      });
      // 31 days after hard expiry with no renewal: profile is purged.
      await store.sweepHabitRetention('2027-04-09T10:00:00.000Z');
      expect(await store.readHabitProfile(scope))
        .toEqual({ knownNetworks: [], knownFingerprints: [], lastObserved: null });
      // A live record keeps fresh entries; only stale rows expire.
      const liveScope = { ...scope, enrolmentRef: 'er-live' };
      await store.recordLastObserved(liveScope, {
        observedAt: '2027-04-09T10:00:00.000Z', asn: 'AS64500', country: 'CA', clientMeta: CLIENT_META,
      });
      await store.sweepHabitRetention('2027-04-10T10:00:00.000Z');
      expect((await store.readHabitProfile(liveScope)).lastObserved).not.toBeNull();
      await store.sweepHabitRetention('2027-12-31T10:00:00.000Z');
      expect((await store.readHabitProfile(liveScope)).lastObserved).toBeNull();
    } finally {
      database.close();
    }
  });
});

describe('RM-E review fixes: startup wiring and stale links (MAJOR)', () => {
  it('runs the clause 26 rewrite and expiry sweeps from start()', async () => {
    const shared = await makeStore();
    const first = await makeAuthority({ sharedStore: shared });
    const lifecycle: string[] = [];
    try {
      const { approved } = await enrolNode(first);
      const record = approved.enrolment;
      expect(record.hardExpiresAt).toBe('2027-03-09T10:00:00.000Z');
      const lowered = await makeAuthority({
        sharedStore: shared,
        config: { maxEnrolmentAgeDays: 30, refreshWindowDays: 14 },
        onLifecycle: (event) => { lifecycle.push(event.kind); },
      });
      try {
        lowered.clock.advanceDays(45);
        await lowered.authority.start();
        const stored = await lowered.authority.store.findEnrolment(record.enrolmentRef);
        expect(stored?.hardExpiresAt).toBe('2027-01-08T10:00:00.000Z');
        expect(stored?.status).toBe('hard-expired');
        expect(lifecycle).toContain('hard-expired');
      } finally {
        lowered.authority.stop();
        lowered.close();
      }
    } finally {
      first.close();
    }
  });

  it('closes an open link that misses refresh past its bound', async () => {
    const closes: string[] = [];
    const fixture = await makeAuthority({
      onLinkClose: (event) => { closes.push(event.reason); },
    });
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      expect((await doHandshake(fixture, key, record)).ok).toBe(true);
      fixture.clock.advanceMs(24 * 3_600_000 + 4 * 60_000);
      await fixture.authority.runSweeps();
      expect(closes).toEqual([]);
      fixture.clock.advanceMs(2 * 60_000);
      await fixture.authority.runSweeps();
      expect(closes).toEqual(['link-auth-expired']);
      expect(fixture.authority.liveLink(record.enrolmentRef)).toBeUndefined();
    } finally {
      fixture.close();
    }
  });
});

describe('RM-E review fixes: clause 23 abuse bounds (MAJOR)', () => {
  it('never evicts a live handshake challenge under an unauthenticated flood', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const binding = { meshId: BINDING.meshId, endpoint: BINDING.endpoint, tenantId: 'sentropic' };
      const first = fixture.authority.issueHandshakeChallenge(binding) as {
        nonce: string; serverTime: string;
      };
      let busy = 0;
      for (let index = 0; index < 1100; index += 1) {
        try {
          fixture.authority.issueHandshakeChallenge(binding);
        } catch (error) {
          expect((error as Error).message).toBe('handshake_busy');
          busy += 1;
        }
      }
      expect(busy).toBeGreaterThan(0);
      const { signEnrolmentPayload: sign } = await import('../../src/node-enrolment/index.js');
      const authCore = {
        nonce: first.nonce, meshId: BINDING.meshId, endpoint: BINDING.endpoint,
        tenantId: 'sentropic', serverTime: first.serverTime, nodeId: record.nodeId,
        enrolmentRef: record.enrolmentRef, protocolVersions: ['trunk/1'],
        clientMeta: CLIENT_META, clientTime: fixture.clock.nowIso(),
      };
      const outcome = await fixture.authority.verifyLinkHandshake({
        enrolmentRef: record.enrolmentRef, authCore,
        sig: sign(key.privateKey, authCore),
      });
      expect(outcome.ok).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it('caps concurrent pre-auth and refresh-challenge work per endpoint', async () => {
    const fixture = await makeAuthority();
    try {
      for (let index = 0; index < 64; index += 1) {
        expect(fixture.authority.acquirePreAuthSlot()).toBe(true);
      }
      expect(fixture.authority.acquirePreAuthSlot()).toBe(false);
      fixture.authority.releasePreAuthSlot();
      expect(fixture.authority.acquirePreAuthSlot()).toBe(true);
      for (let index = 0; index < 64; index += 1) {
        fixture.authority.releasePreAuthSlot();
      }
      for (let index = 0; index < 64; index += 1) {
        expect(fixture.authority.noteRefreshChallengeEnter()).toBe(true);
      }
      expect(fixture.authority.noteRefreshChallengeEnter()).toBe(false);
      fixture.authority.noteRefreshChallengeExit();
      expect(fixture.authority.noteRefreshChallengeEnter()).toBe(true);
    } finally {
      fixture.close();
    }
  });
});

describe('RM-E review fixes: tenant inventory and day-1 scope (MAJOR)', () => {
  it('refuses first-login bootstrap outside the configured inventory', async () => {
    const fixture = await makeAuthority({ bootstrapTenantIds: ['sentropic'] });
    try {
      expect(await fixture.authority.bootstrapFirstLogin({
        tenantId: 'evil-tenant', subjectUserId: USER_ID,
      })).toEqual({ ok: false, code: 'tenant-not-in-inventory' });
      expect(await fixture.authority.store.hasTenant('remote-prod', 'evil-tenant')).toBe(false);
    } finally {
      fixture.close();
    }
  });

  it('refuses a shared workspace scope on day 1', async () => {
    const fixture = await makeAuthority();
    try {
      const opened = await openCeremony(fixture, {
        key: makeKey(), nodeId: 'node-scope', workspaceScope: 'shared-team',
      });
      expect(await fixture.authority.approveCeremony({
        ceremonyRef: opened.ceremonyRef, code: opened.code, session: SESSION,
        proof: await mintProof(fixture, { targetId: opened.ceremonyRef }),
      })).toEqual({ ok: false, code: 'workspace-scope-refused' });
    } finally {
      fixture.close();
    }
  });

  it('limits wrong ceremony codes per account across ceremonies', async () => {
    const fixture = await makeAuthority();
    try {
      const view = (ref: string, code: string) => fixture.authority.ceremonyApprovalView({
        ceremonyRef: ref, code, session: SESSION,
      });
      const first = await openCeremony(fixture, { key: makeKey(), nodeId: 'node-w1' });
      for (let index = 0; index < 3; index += 1) {
        expect(await view(first.ceremonyRef, 'XXXXXXXXXX'))
          .toEqual({ ok: false, code: 'ceremony-code-invalid' });
      }
      const second = await openCeremony(fixture, { key: makeKey(), nodeId: 'node-w2' });
      for (let index = 0; index < 2; index += 1) {
        expect(await view(second.ceremonyRef, 'XXXXXXXXXX'))
          .toEqual({ ok: false, code: 'ceremony-code-invalid' });
      }
      // Five wrong entries for the account: even the right code locks.
      expect(await view(second.ceremonyRef, second.code))
        .toEqual({ ok: false, code: 'ceremony-code-locked' });
      fixture.clock.advanceMs(600_001);
      const third = await openCeremony(fixture, { key: makeKey(), nodeId: 'node-w3' });
      expect((await view(third.ceremonyRef, third.code)).ok).toBe(true);
    } finally {
      fixture.close();
    }
  });
});

describe('RM-E review fixes: minor correctness items', () => {
  it('fails step-up confirmation honestly at habit capacity', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      const scope = { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: record.enrolmentRef };
      const now = fixture.clock.nowIso();
      for (const family of ['h2a/7', 'h2a/8', 'h2a/9']) {
        await fixture.authority.store.insertKnownFingerprint(scope, {
          clientFamily: family, platform: 'linux', arch: 'x64', firstSeenAt: now, lastSeenAt: now,
        });
      }
      expect((await doRefresh(fixture, key, record, {
        clientMeta: { clientVersion: 'unknown/5.0.0', platform: 'linux', arch: 'x64' },
      })).ok).toBe(true);
      const pending = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(pending?.stepUpRequired).toBe(true);
      fixture.clock.advanceMs(1000);
      const confirmed = await fixture.authority.confirmAnomalyStepUp({
        enrolmentRef: record.enrolmentRef, session: SESSION,
        proof: await mintProof(fixture, {
          purpose: 'anomaly-step-up',
          targetId: `${record.enrolmentRef}:${pending?.stepUpChallengeId}`,
        }),
      });
      expect(confirmed).toEqual({ ok: false, code: 'habit-capacity-exceeded' });
      const stored = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      expect(stored?.stepUpRequired).toBe(true);
    } finally {
      fixture.close();
    }
  });

  it('advances the clause 19 revision on status patches only', async () => {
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
        enrolmentRef: 'er-rev', meshId: 'remote-prod',
        endpoint: 'wss://remote.sent-tech.ca/trunk/v1', tenantId: 'sentropic',
        userId: USER_ID, nodeId: 'node-rev', publicKey: makeKey().publicKey,
        fingerprint: 'AAAA-BBBB-CCCC-DDDD', deviceName: 'rev',
        usages: ['sessions.observe'], workspaceScope: 'personal',
        approval: { client: 'remote', acr: 'passkey-fresh', amr: ['hwk'], authTime: now, jti: 'jti-rev' },
        approvedAt: now, hardExpiresAt: '2027-03-09T10:00:00.000Z', lastRefreshedAt: now,
        refreshExpiresAt: '2026-12-23T10:00:00.000Z', linkAuthExpiresAt: '2026-12-10T10:00:00.000Z',
        status: 'live', stepUpRequired: false, instances: [],
      });
      const before = await store.readStateRevision('remote-prod', 'sentropic');
      await store.updateEnrolmentFields('er-rev', { lastRefreshedAt: '2026-12-09T11:00:00.000Z' });
      expect(await store.readStateRevision('remote-prod', 'sentropic')).toBe(before);
      await store.updateEnrolmentFields('er-rev', { status: 'step-up-required', stepUpRequired: true });
      expect(await store.readStateRevision('remote-prod', 'sentropic')).toBe(before + 1);
    } finally {
      database.close();
    }
  });

  it('rejects an unknown held action at step-up confirmation', async () => {
    const fixture = await makeAuthority();
    try {
      const { key, approved } = await enrolNode(fixture);
      const record = approved.enrolment;
      await doRefresh(fixture, key, record, {
        clientMeta: { clientVersion: 'other/1.0.0', platform: 'linux', arch: 'x64' },
      });
      const pending = await fixture.authority.store.findEnrolment(record.enrolmentRef);
      fixture.clock.advanceMs(1000);
      const outcome = await fixture.authority.confirmAnomalyStepUp({
        enrolmentRef: record.enrolmentRef, session: SESSION,
        proof: await mintProof(fixture, {
          purpose: 'anomaly-step-up',
          targetId: `${record.enrolmentRef}:${pending?.stepUpChallengeId}`,
        }),
        heldAction: 'sessions.destroy-everything',
      });
      expect(outcome).toEqual({ ok: false, code: 'held-action-invalid' });
    } finally {
      fixture.close();
    }
  });

  it('pins the clause 24 fingerprint golden vector', async () => {
    const { createHash } = await import('node:crypto');
    const { enrolmentFingerprint } = await import('../../src/node-enrolment/index.js');
    const raw = new Uint8Array(Array.from({ length: 32 }, (_, index) => index));
    const digest = createHash('sha256').update(raw).digest();
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = 0;
    let bitCount = 0;
    let encoded = '';
    for (const byte of digest.subarray(0, 10)) {
      bits = (bits << 8) | byte;
      bitCount += 8;
      while (bitCount >= 5) {
        encoded += alphabet[(bits >>> (bitCount - 5)) & 0x1f];
        bitCount -= 5;
      }
    }
    const expected = `${encoded.slice(0, 4)}-${encoded.slice(4, 8)}-${encoded.slice(8, 12)}-${encoded.slice(12, 16)}`;
    expect(expected).toHaveLength(19);
    expect(enrolmentFingerprint(raw)).toBe(expected);
  });

  it('surfaces schema errors instead of reading every failure as version 0', async () => {
    const adapter = {
      all: async () => {
        throw new Error('connection reset by peer');
      },
      run: async () => ({ changes: 0 }),
      execDDL: async () => undefined,
      withTransaction: async (operation: (s: unknown) => Promise<unknown>) => operation(adapter),
      qualify: (table: string) => table,
      isUniqueViolation: () => false,
    };
    const store = createEnrolmentStore(adapter as never, {});
    await expect(store.applySchema()).rejects.toThrow(/connection reset/);
  });
});

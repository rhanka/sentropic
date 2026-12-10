// RM-E increment 1 — persistence: the WET-2.2 enrolment store on empty
// PostgreSQL and SQLite profiles. Node record + instance sub-identities
// (clause 4), consumed single-use step-up `jti` table (clause 12),
// consumed_refresh_nonces (clause 25), per-node habit profile (clause 27),
// revoked public-key blacklist (clause 18), clause 19 propagation allow-rules
// and user-validation grants, the first-approval review clock (§5.5),
// restart survival and forward migration from an old compatible schema.

import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ENROLMENT_SECURITY_CONFIG,
  ENROLMENT_MIGRATIONS,
  ENROLMENT_SCHEMA_VERSION,
  type EnrolmentStore,
  type NewEnrolmentRecord,
  clientFamilyOf,
  createEnrolmentStore,
  createPostgresEnrolmentAdapter,
  createSqliteEnrolmentAdapter,
  enrolmentFingerprint,
} from '../../src/node-enrolment/index.js';

const pgEnabled = Boolean(process.env.CM_PG_URL);
const requireModule = createRequire(import.meta.url);

const NOW = '2026-12-09T10:00:00.000Z';
const LATER = '2026-12-09T10:05:00.000Z';

interface StoreFixture {
  readonly store: EnrolmentStore;
  teardown(): Promise<void>;
}

const sqliteStore = async (db?: DatabaseSync): Promise<StoreFixture> => {
  const database = db ?? new DatabaseSync(':memory:');
  // File-backed restart fixture: the default rollback journal with sync off
  // keeps commits fast on slow container filesystems (switching a fresh file
  // to WAL costs seconds of sync latency there), while the close/reopen
  // below still proves durable rows (data lands in the DB file; sync=OFF
  // only relaxes power-loss survival, which this fixture does not test).
  database.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=OFF');
  const store = createEnrolmentStore(createSqliteEnrolmentAdapter(database), {});
  await store.applySchema();
  return { store, teardown: async () => database.close() };
};

interface PgPool {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
  connect(): Promise<{ query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>; release(): void }>;
  end(): Promise<void>;
}

const postgresStore = async (schema?: string): Promise<StoreFixture & { schema: string; endPool(): Promise<void> }> => {
  const pg = requireModule('pg') as { Pool: new (options: unknown) => PgPool };
  const pool = new pg.Pool({ connectionString: process.env.CM_PG_URL, max: 4, connectionTimeoutMillis: 2000 });
  const name = schema ?? `rme_${randomBytes(6).toString('hex')}`;
  await pool.query(`CREATE SCHEMA IF NOT EXISTS "${name}"`);
  const store = createEnrolmentStore(createPostgresEnrolmentAdapter({ pool, schema: name }), {});
  await store.applySchema();
  return {
    schema: name,
    store,
    endPool: async () => {
      await pool.end();
    },
    teardown: async () => {
      await pool.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
      await pool.end();
    },
  };
};

const rawKey = (): Uint8Array => randomBytes(32);
const publicKey = (): string => Buffer.from(rawKey()).toString('base64');

interface RecordOverrides {
  enrolmentRef?: string;
  meshId?: string;
  tenantId?: string;
  userId?: string;
  nodeId?: string;
  instances?: number;
}

const record = (over: RecordOverrides = {}): NewEnrolmentRecord => ({
  enrolmentRef: over.enrolmentRef ?? `er-${randomBytes(8).toString('hex')}`,
  meshId: over.meshId ?? 'remote-prod',
  endpoint: 'remote.sent-tech.ca',
  tenantId: over.tenantId ?? 'sentropic',
  userId: over.userId ?? 'user-1',
  nodeId: over.nodeId ?? `node-${randomBytes(6).toString('hex')}`,
  publicKey: publicKey(),
  fingerprint: enrolmentFingerprint(rawKey()),
  deviceName: 'work-laptop',
  usages: ['sessions.observe', 'sessions.operate'],
  workspaceScope: 'personal',
  approval: { client: 'remote', acr: 'passkey-fresh', amr: ['hwk', 'user', 'mfa'], authTime: NOW, jti: `jti-${randomBytes(8).toString('hex')}` },
  approvedAt: NOW,
  hardExpiresAt: '2027-03-09T10:00:00.000Z',
  lastRefreshedAt: NOW,
  refreshExpiresAt: '2026-12-23T10:00:00.000Z',
  linkAuthExpiresAt: '2026-12-10T10:00:00.000Z',
  status: 'live',
  instances: Array.from({ length: over.instances ?? 0 }, (_, index) => ({
    instanceId: `inst-${index}`,
    instancePublicKey: publicKey(),
    instanceFingerprint: enrolmentFingerprint(rawKey()),
    boundAt: NOW,
  })),
});

const storeScenarios = (label: string, setup: () => Promise<StoreFixture>, timeout?: number): void => {
  describe(`${label} enrolment store`, timeout ? { timeout } : {}, () => {
    it('starts empty on a fresh schema', async () => {
      const fixture = await setup();
      try {
        expect(await fixture.store.findEnrolment('er-none')).toBeNull();
        expect(await fixture.store.findEnrolmentByTuple({ meshId: 'remote-prod', tenantId: 'sentropic', userId: 'user-1', nodeId: 'node-x' })).toBeNull();
        expect(await fixture.store.readHabitProfile({ meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: 'er-none' })).toEqual({
          knownNetworks: [],
          knownFingerprints: [],
          lastObserved: null,
        });
        expect(await fixture.store.isPublicKeyBlacklisted(publicKey())).toBe(false);
        expect(await fixture.store.readReviewClock()).toBeNull();
        expect(await fixture.store.readStateRevision('remote-prod', 'sentropic')).toBe(0);
        expect(await fixture.store.readPropagationRules('remote-prod', 'sentropic')).toEqual([]);
      } finally {
        await fixture.teardown();
      }
    });

    it('round-trips a node record with its instance sub-identities', async () => {
      const fixture = await setup();
      try {
        const input = record({ instances: 2 });
        expect(await fixture.store.insertEnrolment(input)).toEqual({ ok: true });
        const loaded = await fixture.store.findEnrolment(input.enrolmentRef);
        expect(loaded).not.toBeNull();
        expect(loaded?.enrolmentRef).toBe(input.enrolmentRef);
        expect(loaded?.meshId).toBe('remote-prod');
        expect(loaded?.endpoint).toBe('remote.sent-tech.ca');
        expect(loaded?.tenantId).toBe('sentropic');
        expect(loaded?.userId).toBe('user-1');
        expect(loaded?.nodeId).toBe(input.nodeId);
        expect(loaded?.publicKey).toBe(input.publicKey);
        expect(loaded?.fingerprint).toBe(input.fingerprint);
        expect(loaded?.deviceName).toBe('work-laptop');
        expect(loaded?.usages).toEqual(['sessions.observe', 'sessions.operate']);
        expect(loaded?.workspaceScope).toBe('personal');
        expect(loaded?.approval.jti).toBe(input.approval.jti);
        expect(loaded?.approvedAt).toBe(NOW);
        expect(loaded?.hardExpiresAt).toBe('2027-03-09T10:00:00.000Z');
        expect(loaded?.lastRefreshedAt).toBe(NOW);
        expect(loaded?.refreshExpiresAt).toBe('2026-12-23T10:00:00.000Z');
        expect(loaded?.linkAuthExpiresAt).toBe('2026-12-10T10:00:00.000Z');
        expect(loaded?.status).toBe('live');
        expect(loaded?.stepUpRequired).toBe(false);
        expect(loaded?.instances.map((entry) => entry.instanceId).sort()).toEqual(['inst-0', 'inst-1']);
        expect(loaded?.instances[0]).toMatchObject({ instanceId: 'inst-0', status: 'live', boundAt: NOW });
        const byTuple = await fixture.store.findEnrolmentByTuple({ meshId: 'remote-prod', tenantId: 'sentropic', userId: 'user-1', nodeId: input.nodeId });
        expect(byTuple?.enrolmentRef).toBe(input.enrolmentRef);
      } finally {
        await fixture.teardown();
      }
    });

    it('enforces one live record per (meshId, tenantId, user, node)', async () => {
      const fixture = await setup();
      try {
        const first = record({ nodeId: 'node-same' });
        await fixture.store.insertEnrolment(first);
        expect(await fixture.store.insertEnrolment(record({ enrolmentRef: 'er-other', nodeId: 'node-same' }))).toEqual({ ok: false, code: 'duplicate-tuple' });
        expect(await fixture.store.insertEnrolment(record({ enrolmentRef: first.enrolmentRef, nodeId: 'node-other' }))).toEqual({ ok: false, code: 'duplicate-ref' });
        expect(await fixture.store.insertEnrolment(record({ enrolmentRef: 'er-tenant2', nodeId: 'node-same', tenantId: 'isolation-fixture' }))).toEqual({ ok: true });
        expect(await fixture.store.insertEnrolment(record({ enrolmentRef: 'er-user2', nodeId: 'node-same', userId: 'user-2' }))).toEqual({ ok: true });
      } finally {
        await fixture.teardown();
      }
    });

    it('caps instances at 4096 including revoked identities and refuses rebinding', async () => {
      const fixture = await setup();
      try {
        expect(await fixture.store.insertEnrolment(record({ enrolmentRef: 'er-cap', instances: 4096 }))).toEqual({ ok: true });
        expect((await fixture.store.findEnrolment('er-cap'))?.instances.length).toBe(4096);
        const extra = { instanceId: 'inst-extra', instancePublicKey: publicKey(), instanceFingerprint: enrolmentFingerprint(rawKey()), boundAt: NOW };
        expect(await fixture.store.bindInstance('er-cap', extra)).toEqual({ ok: false, code: 'instance-quota-exceeded' });
        expect(await fixture.store.revokeInstance('er-cap', 'inst-2000', LATER, 'user')).toEqual({ ok: true });
        expect(await fixture.store.revokeInstance('er-cap', 'inst-2000', LATER, 'user')).toEqual({ ok: false, code: 'already-revoked' });
        expect(await fixture.store.bindInstance('er-cap', { ...extra, instanceId: 'inst-2000' })).toEqual({ ok: false, code: 'instance-revoked' });
        expect(await fixture.store.bindInstance('er-cap', extra)).toEqual({ ok: false, code: 'instance-quota-exceeded' });
        expect(await fixture.store.revokeInstance('er-cap', 'inst-none', LATER, 'user')).toEqual({ ok: false, code: 'unknown-instance' });
        expect(await fixture.store.revokeInstance('er-none', 'inst-0', LATER, 'user')).toEqual({ ok: false, code: 'unknown-enrolment' });
        const sibling = await fixture.store.findEnrolment('er-cap');
        expect(sibling?.instances.find((entry) => entry.instanceId === 'inst-2001')?.status).toBe('live');
        expect(sibling?.status).toBe('live');
      } finally {
        await fixture.teardown();
      }
    });

    it('consumes single-use step-up jtis atomically with target binding', async () => {
      const fixture = await setup();
      try {
        const jtiInput = { jti: 'jti-1', purpose: 'enrol-approve', targetId: 'cerem-1', siteSessionId: 'site-1', userId: 'user-1', consumedAt: NOW, expiresAt: LATER };
        expect(await fixture.store.consumeStepUpJti(jtiInput)).toEqual({ ok: true });
        expect(await fixture.store.consumeStepUpJti(jtiInput)).toEqual({ ok: false, code: 'step-up-already-consumed' });
        expect(await fixture.store.consumeStepUpJti({ ...jtiInput, targetId: 'cerem-2' })).toEqual({ ok: false, code: 'step-up-target-mismatch' });
        expect(await fixture.store.consumeStepUpJti({ ...jtiInput, purpose: 'anomaly-step-up' })).toEqual({ ok: false, code: 'step-up-target-mismatch' });
      } finally {
        await fixture.teardown();
      }
    });

    it('tracks consumed refresh nonces with replay refusal, rate count and sweep', async () => {
      const fixture = await setup();
      try {
        const nonce = { enrolmentRef: 'er-a', nonceId: 'nonce-1', expiresAt: LATER, consumedAt: NOW };
        expect(await fixture.store.insertRefreshNonce(nonce)).toEqual({ ok: true });
        expect(await fixture.store.insertRefreshNonce(nonce)).toEqual({ ok: false, code: 'refresh-nonce-replay' });
        expect(await fixture.store.countCommittedRefreshes('er-a', '2026-12-09T09:00:00.000Z')).toBe(1);
        expect(await fixture.store.countCommittedRefreshes('er-a', '2026-12-09T10:00:01.000Z')).toBe(0);
        await fixture.store.insertRefreshNonce({ enrolmentRef: 'er-a', nonceId: 'nonce-2', expiresAt: LATER, consumedAt: LATER });
        expect(await fixture.store.sweepExpiredRefreshNonces('2026-12-09T10:05:01.000Z')).toBe(0);
        expect(await fixture.store.sweepExpiredRefreshNonces('2026-12-09T11:00:01.000Z')).toBe(1);
        expect(await fixture.store.countCommittedRefreshes('er-a', '2026-12-09T09:00:00.000Z')).toBe(1);
      } finally {
        await fixture.teardown();
      }
    });

    it('seeds, caps, retains and wipes the per-node habit profile', async () => {
      const fixture = await setup();
      try {
        const scope = { meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: 'er-habit' };
        expect(await fixture.store.insertKnownFingerprint(scope, { clientFamily: 'h2a/0', platform: 'linux', arch: 'x64', firstSeenAt: NOW, lastSeenAt: NOW })).toBe('ok');
        for (let index = 1; index < 4; index += 1) {
          expect(await fixture.store.insertKnownFingerprint(scope, { clientFamily: `h2a/${index}`, platform: 'linux', arch: 'x64', firstSeenAt: NOW, lastSeenAt: NOW })).toBe('ok');
        }
        expect(await fixture.store.insertKnownFingerprint(scope, { clientFamily: 'h2a/9', platform: 'linux', arch: 'x64', firstSeenAt: NOW, lastSeenAt: NOW })).toBe('capacity-exceeded');
        expect(await fixture.store.touchKnownFingerprint(scope, { clientFamily: 'h2a/0', platform: 'linux', arch: 'x64' }, LATER)).toBe(true);
        for (let index = 0; index < 16; index += 1) {
          expect(await fixture.store.insertKnownNetwork(scope, { asn: `asn-${index}`, country: 'CA', firstSeenAt: NOW, lastSeenAt: NOW })).toBe('ok');
        }
        expect(await fixture.store.insertKnownNetwork(scope, { asn: 'asn-new', country: 'CA', firstSeenAt: NOW, lastSeenAt: NOW })).toBe('capacity-exceeded');
        await fixture.store.recordLastObserved(scope, { observedAt: LATER, asn: 'asn-0', country: 'CA', clientMeta: { clientVersion: 'h2a/0.27.0', platform: 'linux', arch: 'x64' } });
        const profile = await fixture.store.readHabitProfile(scope);
        expect(profile.knownNetworks.length).toBe(16);
        expect(profile.knownFingerprints.find((entry) => entry.clientFamily === 'h2a/0')?.lastSeenAt).toBe(LATER);
        expect(profile.lastObserved?.observedAt).toBe(LATER);
        expect(await fixture.store.sweepHabitRetention('2027-03-09T10:05:01.000Z')).toBe(20);
        const expired = await fixture.store.readHabitProfile(scope);
        expect(expired.knownNetworks.length).toBe(0);
        expect(expired.knownFingerprints.length).toBe(0);
        expect(expired.lastObserved).not.toBeNull();
        await fixture.store.wipeHabitProfile(scope);
        expect(await fixture.store.readHabitProfile(scope)).toEqual({ knownNetworks: [], knownFingerprints: [], lastObserved: null });
      } finally {
        await fixture.teardown();
      }
    });

    it('blacklists revoked public keys against future enrolment', async () => {
      const fixture = await setup();
      try {
        const revokedKey = publicKey();
        expect(await fixture.store.isPublicKeyBlacklisted(revokedKey)).toBe(false);
        await fixture.store.blacklistPublicKey({ publicKey: revokedKey, fingerprint: enrolmentFingerprint(rawKey()), revokedAt: NOW, reason: 'revoked' });
        expect(await fixture.store.isPublicKeyBlacklisted(revokedKey)).toBe(true);
        expect(await fixture.store.isPublicKeyBlacklisted(publicKey())).toBe(false);
      } finally {
        await fixture.teardown();
      }
    });

    it('manages clause 19 allow-rules and user-validation grants under the 256 cap', async () => {
      const fixture = await setup();
      try {
        for (let index = 0; index < 256; index += 1) {
          expect(await fixture.store.upsertPropagationAllowRule({ meshId: 'remote-prod', tenantId: 'sentropic', fromMeshId: `pages-${index}`, fromTenantId: 'sentropic', resourceKinds: ['artifacts'], updatedAt: NOW })).toBe('ok');
        }
        expect(await fixture.store.upsertPropagationAllowRule({ meshId: 'remote-prod', tenantId: 'sentropic', fromMeshId: 'pages-extra', fromTenantId: 'sentropic', resourceKinds: ['artifacts'], updatedAt: NOW })).toBe('propagation-quota-exceeded');
        expect(await fixture.store.removePropagationAllowRule('remote-prod', 'sentropic', 'pages-255', 'sentropic')).toBe(true);
        expect(await fixture.store.removePropagationAllowRule('remote-prod', 'sentropic', 'pages-255', 'sentropic')).toBe(false);
        expect(await fixture.store.upsertPropagationAllowRule({ meshId: 'remote-prod', tenantId: 'sentropic', fromMeshId: 'pages-extra', fromTenantId: 'sentropic', resourceKinds: ['artifacts'], updatedAt: NOW })).toBe('ok');
        expect(await fixture.store.upsertPropagationUserGrant({ meshId: 'remote-prod', tenantId: 'sentropic', userId: 'user-1', fromMeshId: 'pages-0', fromTenantId: 'sentropic', validated: true, updatedAt: LATER })).toBe('ok');
        expect(await fixture.store.readPropagationUserGrants('remote-prod', 'sentropic', 'user-1')).toEqual([
          { fromMeshId: 'pages-0', fromTenantId: 'sentropic', validated: true, updatedAt: LATER },
        ]);
        expect(await fixture.store.removePropagationUserGrant('remote-prod', 'sentropic', 'user-1', 'pages-0', 'sentropic')).toBe(true);
        expect(await fixture.store.readPropagationUserGrants('remote-prod', 'sentropic', 'user-1')).toEqual([]);
        const rules = await fixture.store.readPropagationRules('remote-prod', 'sentropic');
        expect(rules.length).toBe(256);
        expect(rules.find((rule) => rule.fromMeshId === 'pages-extra')).toEqual({ fromMeshId: 'pages-extra', fromTenantId: 'sentropic', resourceKinds: ['artifacts'], updatedAt: NOW });
      } finally {
        await fixture.teardown();
      }
    });

    it('advances a monotonic per-attachment state revision', async () => {
      const fixture = await setup();
      try {
        expect(await fixture.store.advanceStateRevision('remote-prod', 'sentropic')).toBe(1);
        expect(await fixture.store.advanceStateRevision('remote-prod', 'sentropic')).toBe(2);
        expect(await fixture.store.readStateRevision('remote-prod', 'sentropic')).toBe(2);
        expect(await fixture.store.readStateRevision('remote-prod', 'isolation-fixture')).toBe(0);
      } finally {
        await fixture.teardown();
      }
    });

    it('records the first-approval review clock exactly once under concurrency', async () => {
      const fixture = await setup();
      try {
        const attempts = await Promise.all([fixture.store.recordFirstEnrolment(NOW), fixture.store.recordFirstEnrolment(NOW), fixture.store.recordFirstEnrolment(NOW)]);
        expect(new Set(attempts.map((attempt) => attempt.firstEnrolledAt)).size).toBe(1);
        expect(new Set(attempts.map((attempt) => attempt.writeReviewAt)).size).toBe(1);
        expect(attempts.filter((attempt) => attempt.created).length).toBe(1);
        expect(attempts[0].writeReviewAt).toBe('2027-02-07T10:00:00.000Z');
        const again = await fixture.store.recordFirstEnrolment(LATER);
        expect(again.created).toBe(false);
        expect(again.firstEnrolledAt).toBe(attempts[0].firstEnrolledAt);
        expect(await fixture.store.readReviewClock()).toEqual({ firstEnrolledAt: attempts[0].firstEnrolledAt, writeReviewAt: attempts[0].writeReviewAt });
      } finally {
        await fixture.teardown();
      }
    });
  });
};

storeScenarios('SQLite', () => sqliteStore());
if (pgEnabled) {
  // PostgreSQL scenarios run real DDL commits against the qualification
  // container; scope a generous timeout to this suite only (same pattern
  // as tests/storage/postgres-instance-multiprocess.spec.ts).
  storeScenarios('PostgreSQL', () => postgresStore(), 60_000);
}

describe('SQLite file restart and compatible migration', () => {
  it('keeps every durable row across a store restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rme-restart-'));
    try {
      const file = join(dir, 'store.db');
      const first = await sqliteStore(new DatabaseSync(file));
      try {
        await first.store.insertEnrolment(record({ enrolmentRef: 'er-keep', instances: 2 }));
        await first.store.insertKnownFingerprint({ meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: 'er-keep' }, { clientFamily: 'h2a/0', platform: 'linux', arch: 'x64', firstSeenAt: NOW, lastSeenAt: NOW });
        await first.store.blacklistPublicKey({ publicKey: 'revoked-key-material', fingerprint: enrolmentFingerprint(rawKey()), revokedAt: NOW, reason: 'revoked' });
        await first.store.advanceStateRevision('remote-prod', 'sentropic');
        await first.store.recordFirstEnrolment(NOW);
        await first.store.consumeStepUpJti({ jti: 'jti-keep', purpose: 'enrol-approve', targetId: 'cerem-keep', siteSessionId: 'site-1', userId: 'user-1', consumedAt: NOW, expiresAt: LATER });
      } finally {
        await first.teardown();
      }
      const reopened = await sqliteStore(new DatabaseSync(file));
      try {
        const loaded = await reopened.store.findEnrolment('er-keep');
        expect(loaded?.instances.length).toBe(2);
        expect((await reopened.store.readHabitProfile({ meshId: 'remote-prod', tenantId: 'sentropic', enrolmentRef: 'er-keep' })).knownFingerprints.length).toBe(1);
        expect(await reopened.store.isPublicKeyBlacklisted('revoked-key-material')).toBe(true);
        expect(await reopened.store.readStateRevision('remote-prod', 'sentropic')).toBe(1);
        expect((await reopened.store.readReviewClock())?.firstEnrolledAt).toBe(NOW);
        expect(await reopened.store.consumeStepUpJti({ jti: 'jti-keep', purpose: 'enrol-approve', targetId: 'cerem-keep', siteSessionId: 'site-1', userId: 'user-1', consumedAt: LATER, expiresAt: LATER })).toEqual({ ok: false, code: 'step-up-already-consumed' });
      } finally {
        await reopened.teardown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('migrates a version-1 schema forward without losing rows and refuses newer schemas', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const legacy = createEnrolmentStore(createSqliteEnrolmentAdapter(db), { migrationsThrough: 1 });
      await legacy.applySchema();
      const old = record({ enrolmentRef: 'er-old' });
      await legacy.insertEnrolment(old);
      const current = createEnrolmentStore(createSqliteEnrolmentAdapter(db), {});
      await current.applySchema();
      expect((await current.findEnrolment('er-old'))?.publicKey).toBe(old.publicKey);
      expect(await current.upsertPropagationAllowRule({ meshId: 'remote-prod', tenantId: 'sentropic', fromMeshId: 'pages-0', fromTenantId: 'sentropic', resourceKinds: ['artifacts'], updatedAt: NOW })).toBe('ok');
      await current.applySchema();
      expect((await current.findEnrolment('er-old'))?.publicKey).toBe(old.publicKey);
      const downgrade = createEnrolmentStore(createSqliteEnrolmentAdapter(db), { migrationsThrough: 1 });
      await expect(downgrade.applySchema()).rejects.toMatchObject({ code: 'enrolment-schema-newer-than-code' });
    } finally {
      db.close();
    }
  });
});

describe.skipIf(!pgEnabled)('PostgreSQL restart and compatible migration', { timeout: 60_000 }, () => {
  it('keeps every durable row across a pool restart', async () => {
    const fixture = await postgresStore();
    const schema = fixture.schema;
    await fixture.store.insertEnrolment(record({ enrolmentRef: 'er-pg-keep', instances: 1 }));
    await fixture.store.recordFirstEnrolment(NOW);
    // Pool restart only: ending the pool keeps the schema and its rows;
    // teardown would DROP SCHEMA and the reopen below would start empty.
    await fixture.endPool();
    const reopened = await postgresStore(schema);
    try {
      const loaded = await reopened.store.findEnrolment('er-pg-keep');
      expect(loaded?.instances.length).toBe(1);
      expect((await reopened.store.readReviewClock())?.firstEnrolledAt).toBe(NOW);
      expect(await reopened.store.recordFirstEnrolment(LATER)).toMatchObject({ created: false, firstEnrolledAt: NOW });
    } finally {
      await reopened.teardown();
    }
  });

  it('migrates a version-1 schema forward without losing rows', async () => {
    // Build the version-1 schema from scratch on a fresh schema: the
    // postgresStore fixture pre-applies the latest migrations, which would
    // make the legacy applySchema below refuse the newer meta version.
    const schema = `rme_${randomBytes(6).toString('hex')}`;
    const pg = requireModule('pg') as { Pool: new (options: unknown) => PgPool };
    const pool = new pg.Pool({ connectionString: process.env.CM_PG_URL, max: 2, connectionTimeoutMillis: 2000 });
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      const legacy = createEnrolmentStore(createPostgresEnrolmentAdapter({ pool, schema }), { migrationsThrough: 1 });
      await legacy.applySchema();
      const old = record({ enrolmentRef: 'er-pg-old' });
      await legacy.insertEnrolment(old);
      const current = createEnrolmentStore(createPostgresEnrolmentAdapter({ pool, schema }), {});
      await current.applySchema();
      expect((await current.findEnrolment('er-pg-old'))?.publicKey).toBe(old.publicKey);
      expect(await current.upsertPropagationAllowRule({ meshId: 'remote-prod', tenantId: 'sentropic', fromMeshId: 'pages-0', fromTenantId: 'sentropic', resourceKinds: ['artifacts'], updatedAt: NOW })).toBe('ok');
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  });
});

describe('WET-2.2 clause 24 fingerprint and clause 17 clientFamily', () => {
  it('encodes the fingerprint as 19 chars of RFC 4648 base-32 groups', () => {
    for (let index = 0; index < 16; index += 1) {
      const key = rawKey();
      const fingerprint = enrolmentFingerprint(key);
      expect(fingerprint).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
      expect(fingerprint).toBe(enrolmentFingerprint(key));
    }
    expect(enrolmentFingerprint(Buffer.from('a'.repeat(32), 'ascii'))).toBe('HOR7-L5B3-SJQC-NA6B');
    expect(enrolmentFingerprint(rawKey())).not.toBe(enrolmentFingerprint(rawKey()));
  });

  it('derives clientFamily as the substring before the first dot', () => {
    expect(clientFamilyOf({ clientVersion: 'h2a/0.27.0', platform: 'linux', arch: 'x64' })).toBe('h2a/0');
    expect(clientFamilyOf({ clientVersion: 'standalone', platform: 'linux', arch: 'x64' })).toBe('standalone');
  });

  it('pins the migration chain and schema version', () => {
    expect(ENROLMENT_SCHEMA_VERSION).toBe(ENROLMENT_MIGRATIONS.length);
    expect(ENROLMENT_MIGRATIONS.map((migration) => migration.version)).toEqual([1, 2, 3, 4]);
    expect(DEFAULT_ENROLMENT_SECURITY_CONFIG.maxEnrolmentAgeDays).toBe(90);
    expect(DEFAULT_ENROLMENT_SECURITY_CONFIG.refreshIntervalHours).toBe(24);
    expect(DEFAULT_ENROLMENT_SECURITY_CONFIG.refreshWindowDays).toBe(14);
    expect(DEFAULT_ENROLMENT_SECURITY_CONFIG.expiryWarningThresholdsDays).toEqual([14, 7, 1]);
    expect(DEFAULT_ENROLMENT_SECURITY_CONFIG.habitRetentionDays).toBe(90);
    expect(DEFAULT_ENROLMENT_SECURITY_CONFIG.knownNetworksCapacity).toBe(16);
    expect(DEFAULT_ENROLMENT_SECURITY_CONFIG.knownFingerprintsCapacity).toBe(4);
    expect(DEFAULT_ENROLMENT_SECURITY_CONFIG.maxStepUpProofAgeSec).toBe(300);
    expect(DEFAULT_ENROLMENT_SECURITY_CONFIG.edgeClientIpMode).toBe('unavailable');
  });
});

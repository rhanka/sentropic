// RM-E exposes the node-enrolment surface through the dedicated
// ./node-enrolment subpath export of @sentropic/cluster-mesh (WET-2.2
// clause 8: the enrolment store, adapters, fingerprints and security
// config). The packaging test mirrors the ./trunk one: manifest entry
// plus import of the source entry with function presence checks.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface Pkg {
  version: string;
  exports?: Record<string, { types?: string; import?: string } | unknown>;
}

const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as Pkg;

describe('cluster-mesh ./node-enrolment subpath export', () => {
  it('declares the ./node-enrolment subpath with dist types and import entries', () => {
    expect(manifest.exports?.['./node-enrolment']).toEqual({
      types: './dist/node-enrolment/index.d.ts',
      import: './dist/node-enrolment/index.js',
    });
  });

  it('ships a node-enrolment entry module that re-exports the persistence surface', async () => {
    const source = readFileSync(new URL('../../src/node-enrolment/index.ts', import.meta.url), 'utf8');
    expect(source).toContain("from './store.js'");
    expect(source).toContain("from './store-schema.js'");
    expect(source).toContain("from './adapter-postgres.js'");
    expect(source).toContain("from './adapter-sqlite.js'");
    expect(source).toContain("from './config.js'");
    expect(source).toContain("from './types.js'");
    const entry = (await import('../../src/node-enrolment/index.js')) as Record<string, unknown>;
    expect(typeof entry.createEnrolmentStore).toBe('function');
    expect(typeof entry.createPostgresEnrolmentAdapter).toBe('function');
    expect(typeof entry.createSqliteEnrolmentAdapter).toBe('function');
    expect(typeof entry.enrolmentFingerprint).toBe('function');
    expect(typeof entry.clientFamilyOf).toBe('function');
    expect(typeof entry.parseEnrolmentSecurityConfig).toBe('function');
    expect(entry.ENROLMENT_SCHEMA_VERSION).toBe(5);
    expect(typeof entry.EnrolmentAuthority).toBe('function');
    expect(typeof entry.signEnrolmentPayload).toBe('function');
    expect(typeof entry.createMemoryAuditPort).toBe('function');
    expect(typeof entry.jcsCanonicalize).toBe('function');
    expect(typeof entry.ceremonyOpenPayload).toBe('function');
    expect(typeof entry.signEnrolmentStatusRequest).toBe('function');
    expect(entry.ENROL_APPROVE_PURPOSE).toBe('enrol-approve');
    expect(entry.ENROL_DENY_PURPOSE).toBe('enrol-deny');
    expect(entry.ENROL_REVOKE_PURPOSE).toBe('enrol-revoke');
    expect(entry.ANOMALY_STEP_UP_PURPOSE).toBe('anomaly-step-up');
    expect(entry.OWNER_STEP_UP_ACR).toBe('urn:sentropic:loa:passkey-fresh');
    // The canonical proof contract is reachable from the entry module, with
    // its strict codec and the target builders every caller binds against.
    expect(typeof entry.parseStepUpProof).toBe('function');
    expect(typeof entry.parseCeremonyOpenRequest).toBe('function');
    expect(typeof entry.parseCeremonyOpenOutcome).toBe('function');
    expect(typeof entry.parseCeremonyPollOutcome).toBe('function');
    expect(typeof entry.parseRefreshOutcome).toBe('function');
    expect(typeof entry.parseEnrolmentStatusOutcome).toBe('function');
    expect(typeof entry.enrolApproveTargetId).toBe('function');
    expect(typeof entry.enrolDenyTargetId).toBe('function');
    expect(typeof entry.enrolRevokeTargetId).toBe('function');
    expect(typeof entry.enrolRevokeInstanceTargetId).toBe('function');
    expect(typeof entry.buildEnrolmentApprovalUrl).toBe('function');
    expect(entry.enrolRevokeInstanceTargetId('er_1', 'inst-1')).toBe('er_1:inst-1');
    expect(entry.ENROLMENT_WIRE_ROUTES.status).toBe('/enrolment/v1/status');
    expect(entry.ENROLMENT_MAX_INSTANCES_PER_RECORD).toBe(4096);
    expect(entry.PROPAGATION_MAX_GRANT_TUPLES).toBe(256);
    expect(entry.DEFAULT_ENROLMENT_SECURITY_CONFIG).toMatchObject({
      maxEnrolmentAgeDays: 90,
      refreshIntervalHours: 24,
      refreshWindowDays: 14,
      habitRetentionDays: 90,
      knownNetworksCapacity: 16,
      knownFingerprintsCapacity: 4,
      maxStepUpProofAgeSec: 300,
      edgeClientIpMode: 'unavailable',
    });
  });
});

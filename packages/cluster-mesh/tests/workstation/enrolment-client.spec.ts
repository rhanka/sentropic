import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ENROLMENT_WIRE_ROUTES,
  parseCeremonyOpenRequest,
  parseCeremonyPollRequest,
  parseEnrolmentStatusRequest,
} from '../../src/node-enrolment/wire.js';
import {
  authFilePath,
  checkEnrolmentStatusGate,
  loadEnrolmentRecord,
  loadOrCreateKeyringNodeIdentity,
  pkceS256,
  readAuth,
  resolveEnrolmentRecordPath,
  runEnrolmentCeremony,
  verifyCallbackState,
  withRefreshLock,
  writeAuth,
} from '../../src/workstation/enrolment-client/index.js';
import type { RemoteClientProfile } from '../../src/workstation/profile/schema.js';

const PROFILE: RemoteClientProfile = {
  version: 1,
  profile: 'qualification',
  clusterId: 'preprod-1',
  meshId: 'mesh-preprod-1',
  tenantId: 'tenant-1',
  publicOrigin: 'https://preprod.example.com',
  issuer: 'https://auth.preprod.example.com',
  trunkUrl: 'wss://preprod.example.com/trunk/v1',
  subjectClaim: 'sub',
  oauthClientId: 'h2a-workstation',
  audience: 'https://preprod.example.com',
  scopes: ['openid', 'offline_access'],
  revision: 1,
  expiresAt: '2027-01-19T22:00:00.000Z',
};

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'cm-enrol-'));
  tempDirs.push(dir);
  return dir;
}

describe('workstation/enrolment-client verbatim auth stack', () => {
  it('generates S256 PKCE challenges and verifies callback state in constant time', () => {
    const pkce = pkceS256();
    expect(pkce.verifier.length).toBeGreaterThanOrEqual(43);
    expect(pkce.challenge.length).toBeGreaterThanOrEqual(43);
    expect(verifyCallbackState('state-abc', 'state-abc')).toBe(true);
    expect(verifyCallbackState('state-abc', 'state-xyz')).toBe(false);
  });

  it('keys auth tokens per issuer/federation/resource and isolates clusters', () => {
    const dir = tempDir();
    const scopeA = {
      federation: 'prod',
      issuer: 'https://auth-a.example.com',
      resource: 'https://a.example.com/mcp',
    };
    const scopeB = {
      federation: 'qual',
      issuer: 'https://auth-b.example.com',
      resource: 'https://b.example.com/mcp',
    };
    writeAuth(
      {
        server: 'https://a.example.com',
        issuer: scopeA.issuer,
        accessToken: 'tok-a',
        federation: scopeA.federation,
        resource: scopeA.resource,
      },
      dir,
    );
    writeAuth(
      {
        server: 'https://b.example.com',
        issuer: scopeB.issuer,
        accessToken: 'tok-b',
        federation: scopeB.federation,
        resource: scopeB.resource,
      },
      dir,
    );
    expect(statSync(authFilePath(dir)).mode & 0o777).toBe(0o600);
    expect(readAuth(scopeA, dir)?.accessToken).toBe('tok-a');
    expect(readAuth(scopeB, dir)?.accessToken).toBe('tok-b');
  });

  it('enforces exclusive refresh lock via verbatim refresh-lock', async () => {
    const authFile = join(tempDir(), 'h2a-auth.json');
    const out = await withRefreshLock(authFile, 1_000, async () => 'refreshed');
    expect(out).toBe('refreshed');
  });
});

describe('workstation/enrolment-client keyring ceremony and per-cluster status gate', () => {
  it('runs ceremony open/poll using clause-24 keyring identity and per-cluster record path', async () => {
    const dir = tempDir();
    const identity = loadOrCreateKeyringNodeIdentity(dir);
    expect(identity.fingerprint).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    let pollCount = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (url.endsWith(ENROLMENT_WIRE_ROUTES.ceremonyOpen)) {
        const parsed = parseCeremonyOpenRequest(body);
        expect(parsed).not.toBeNull();
        expect(parsed?.usages).toEqual(['sessions.observe', 'sessions.operate']);
        return new Response(JSON.stringify({
          ceremonyRef: 'cer-1',
          code: 'ABCD-1234',
          pollNonce: 'nonce-1',
          expiresAt: '2026-12-19T22:15:00.000Z',
          fingerprint: identity.fingerprint,
        }), { status: 200 });
      }
      if (url.endsWith(ENROLMENT_WIRE_ROUTES.ceremonyPoll)) {
        expect(parseCeremonyPollRequest(body)).not.toBeNull();
        pollCount += 1;
        if (pollCount === 1) {
          return new Response(JSON.stringify({ status: 'pending', pollNonce: 'nonce-2' }), { status: 200 });
        }
        return new Response(JSON.stringify({
          status: 'enrolled',
          pollNonce: 'nonce-2',
          enrolmentRef: 'enr-1',
          hardExpiresAt: '2027-03-19T22:00:00.000Z',
          refreshExpiresAt: '2026-12-26T22:00:00.000Z',
        }), { status: 200 });
      }
      if (url.endsWith(ENROLMENT_WIRE_ROUTES.status)) {
        expect(parseEnrolmentStatusRequest(body)).not.toBeNull();
        return new Response(JSON.stringify({
          status: 'active',
          serverTime: '2026-12-19T22:01:00.000Z',
          enrolmentRef: 'enr-1',
          hardExpiresAt: '2027-03-19T22:00:00.000Z',
          refreshExpiresAt: '2026-12-26T22:00:00.000Z',
          stepUpRequired: false,
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const result = await runEnrolmentCeremony({
      stateRootDir: dir,
      profile: PROFILE,
      userId: 'user-1',
      accessToken: 'tok-1',
      deviceName: 'laptop',
      clientMeta: { clientVersion: '0.98.0', platform: 'linux', arch: 'x64' },
      sleepImpl: async () => undefined,
      fetchImpl,
      nowIso: () => '2026-12-19T22:00:00.000Z',
    });
    expect(result.record.enrolmentRef).toBe('enr-1');
    expect(loadEnrolmentRecord(dir, PROFILE.clusterId)?.clientVersion).toBe('0.98.0');
    expect(result.approvalUrl).toBe('https://preprod.example.com/enrolment/approve?ceremonyRef=cer-1');
    const recordPath = resolveEnrolmentRecordPath(dir, PROFILE.clusterId);
    expect(recordPath).not.toBe(resolveEnrolmentRecordPath(dir, 'other-cluster'));
    expect(statSync(recordPath).mode & 0o777).toBe(0o600);
    expect(loadEnrolmentRecord(dir, PROFILE.clusterId)?.fingerprint).toBe(identity.fingerprint);
    expect(loadEnrolmentRecord(dir, 'other-cluster')).toBeNull();

    const status = await checkEnrolmentStatusGate({
      stateRootDir: dir,
      clusterId: PROFILE.clusterId,
      fetchImpl,
      nowIso: () => '2026-12-19T22:01:00.000Z',
    });
    expect(status.status).toBe('active');
  });
});

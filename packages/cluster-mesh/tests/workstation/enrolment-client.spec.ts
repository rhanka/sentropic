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
  buildAuthorizationUrl,
  checkEnrolmentStatusGate,
  generatePkcePair,
  isAuthTokenExpired,
  loadAuthToken,
  loadEnrolmentRecord,
  loadOrCreateNodeIdentity,
  resolveEnrolmentRecordPath,
  resolveNodeKeyPath,
  runEnrolmentCeremony,
  saveAuthToken,
  verifyPkceCallbackState,
  withRefreshLock,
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

describe('workstation/enrolment-client PKCE, token store, refresh lock', () => {
  it('generates S256 PKCE pairs and validates callback state safely', () => {
    const pkce = generatePkcePair();
    expect(verifyPkceCallbackState(pkce.state, pkce.state)).toBe(true);
    expect(verifyPkceCallbackState(pkce.state, 'wrong')).toBe(false);
    const url = buildAuthorizationUrl({
      authorizationEndpoint: 'https://auth.preprod.example.com/authorize',
      clientId: 'h2a-workstation',
      redirectUri: 'http://127.0.0.1:41234/cb',
      scopes: ['openid', 'offline_access'],
      pkce,
    });
    expect(url).toContain('code_challenge_method=S256');
  });

  it('persists auth tokens with 0600 mode and enforces exclusive refresh lock', async () => {
    const dir = tempDir();
    const tokenPath = saveAuthToken(dir, {
      version: 1,
      issuer: PROFILE.issuer,
      clientId: PROFILE.oauthClientId,
      accessToken: 'tok-1',
      expiresAtMs: 1_000_000,
      scopes: ['openid'],
    });
    expect(statSync(tokenPath).mode & 0o777).toBe(0o600);
    expect(loadAuthToken(dir)?.accessToken).toBe('tok-1');
    expect(isAuthTokenExpired(loadAuthToken(dir)!, 990_000, 30_000)).toBe(true);

    const lockPath = join(dir, 'refresh.lock');
    await withRefreshLock({ lockPath }, async () => {
      await expect(withRefreshLock({ lockPath }, async () => 'nope')).rejects.toThrow('refresh-lock-busy');
    });
  });
});

describe('workstation/enrolment-client ceremony and unsigned status gate', () => {
  it('runs ceremony open/poll using node-enrolment wire codecs and checks status gate', async () => {
    const dir = tempDir();
    const identity = loadOrCreateNodeIdentity(dir, '2026-12-19T22:00:00.000Z');
    expect(statSync(resolveNodeKeyPath(dir)).mode & 0o777).toBe(0o600);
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
    expect(result.approvalUrl).toBe('https://preprod.example.com/enrolment/approve?ceremonyRef=cer-1');
    expect(statSync(resolveEnrolmentRecordPath(dir)).mode & 0o777).toBe(0o600);
    expect(loadEnrolmentRecord(dir)?.fingerprint).toBe(identity.fingerprint);

    const status = await checkEnrolmentStatusGate({
      stateRootDir: dir,
      fetchImpl,
      nowIso: () => '2026-12-19T22:01:00.000Z',
    });
    expect(status.status).toBe('active');
  });
});

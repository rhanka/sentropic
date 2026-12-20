import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REMOTE_PROFILE_MAX_BYTES,
  fetchAndVerifyRemoteProfile,
  loadVerifiedProfile,
  saveVerifiedProfile,
  verifyRemoteProfile,
} from '../../src/workstation/profile/index.js';

const NOW = Date.parse('2026-12-19T22:00:00.000Z');
const FUTURE = '2027-01-19T22:00:00.000Z';

function makeProfile(overrides: Record<string, unknown> = {}) {
  return {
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
    scopes: ['openid', 'profile', 'offline_access'],
    revision: 1,
    expiresAt: FUTURE,
    ...overrides,
  };
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('workstation/profile verification, fetch, and 0600 store', () => {
  it('verifies pinned SHA-256 and Ed25519 signature before parsing JSON', () => {
    const raw = Buffer.from(JSON.stringify(makeProfile()), 'utf8');
    const verified = verifyRemoteProfile(raw, { kind: 'pinned', sha256: sha256(raw) }, { now: NOW });
    expect(verified.clusterId).toBe('preprod-1');

    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubRaw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64');
    const sig = sign(null, raw, privateKey).toString('base64');
    expect(verifyRemoteProfile(raw, { kind: 'signed', publicKey: pubRaw, signature: sig }, { now: NOW }).revision).toBe(1);

    const garbage = Buffer.from('{not-json', 'utf8');
    expect(() => verifyRemoteProfile(garbage, { kind: 'pinned', sha256: '0'.repeat(64) }, { now: NOW }))
      .toThrow(/pinned digest or trusted signature/i);
  });

  it('enforces revision immutability, origin match, preprod qualification, and size cap', () => {
    const p1Bytes = Buffer.from(JSON.stringify(makeProfile({ revision: 2 })), 'utf8');
    const p1 = verifyRemoteProfile(p1Bytes, { kind: 'pinned', sha256: sha256(p1Bytes) }, { now: NOW });

    const rollback = Buffer.from(JSON.stringify(makeProfile({ revision: 1 })), 'utf8');
    expect(() => verifyRemoteProfile(rollback, { kind: 'pinned', sha256: sha256(rollback) }, { now: NOW, previous: p1 }))
      .toThrow(/older/i);

    const driftBinding = Buffer.from(JSON.stringify(makeProfile({ revision: 3, tenantId: 'other' })), 'utf8');
    expect(() => verifyRemoteProfile(driftBinding, { kind: 'pinned', sha256: sha256(driftBinding) }, { now: NOW, previous: p1 }))
      .toThrow(/binding fields/i);

    const bumped = Buffer.from(JSON.stringify(makeProfile({ revision: 3, scopes: ['openid'] })), 'utf8');
    expect(verifyRemoteProfile(bumped, { kind: 'pinned', sha256: sha256(bumped) }, { now: NOW, previous: p1 }).revision).toBe(3);

    const prodPreprod = Buffer.from(JSON.stringify(makeProfile({ profile: 'production' })), 'utf8');
    expect(() => verifyRemoteProfile(prodPreprod, { kind: 'pinned', sha256: sha256(prodPreprod) }, { now: NOW }))
      .toThrow(/qualification profile/i);

    const huge = new Uint8Array(REMOTE_PROFILE_MAX_BYTES + 1);
    expect(() => verifyRemoteProfile(huge, { kind: 'pinned', sha256: sha256(huge) }, { now: NOW }))
      .toThrow(/exceeds/i);
  });

  it('fetches over HTTPS only without redirects and stores atomically with mode 0600', async () => {
    const raw = Buffer.from(JSON.stringify(makeProfile()), 'utf8');
    const fetchImpl: typeof fetch = async (input, init) => {
      expect(init?.redirect).toBe('error');
      expect(String(input)).toBe('https://preprod.example.com/client-profile.json');
      return new Response(raw, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const { profile, rawBytes } = await fetchAndVerifyRemoteProfile({
      profileUrl: 'https://preprod.example.com/client-profile.json',
      expectedSha256Hex: sha256(raw),
      preprodClusterId: 'preprod-1',
      now: () => NOW,
      fetchImpl,
    });
    expect(profile.publicOrigin).toBe('https://preprod.example.com');

    await expect(fetchAndVerifyRemoteProfile({
      profileUrl: 'http://preprod.example.com/client-profile.json',
      expectedSha256Hex: sha256(raw),
      now: () => NOW,
      fetchImpl,
    })).rejects.toThrow(/bare HTTPS/i);

    const dir = mkdtempSync(join(tmpdir(), 'cm-profile-'));
    tempDirs.push(dir);
    const saved = saveVerifiedProfile(dir, rawBytes);
    expect(statSync(saved).mode & 0o777).toBe(0o600);
    expect(loadVerifiedProfile(dir, { kind: 'pinned', sha256: sha256(raw) }, NOW)?.clusterId).toBe('preprod-1');
  });
});

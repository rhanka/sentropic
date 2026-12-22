/**
 * rc.18 session seal units + mirror send boundary (rhanka/h2a
 * `origin/main`): `sealSession` binds a central-attached row to its
 * process launch with the instance key, `sealedLaunch` only believes
 * a still-live launch, and the seal never leaves the machine (the
 * `attachmentSeal` bait of h2a's `mirror-send-boundary.test.js`,
 * asserted here directly against the ported plan and sanitizer).
 */
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { H2ASession } from '../../src/workstation/local/h2a/session.js';
import { observeProcess } from '../../src/workstation/local/h2a/runtime/handover/admission.js';
import {
  liveProcessLaunch,
  sealSession,
  sealedLaunch,
} from '../../src/workstation/local/h2a/runtime/identity/session-seal.js';
import {
  MIRROR_PRESENCE_PLAN,
  sanitizePresenceForMirror,
} from '../../src/workstation/local/h2a/runtime/mirror/sanitize.js';

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

const INSTANCE = 'muse:seal-fixture:aaaaaaaaaaaa';

function row(overrides: Record<string, unknown> = {}): H2ASession {
  const now = new Date().toISOString();
  return {
    instance: INSTANCE,
    sessionId: 'sess:seal-fixture',
    attachmentId: 'att-fixture-1',
    state: 'live',
    startedAt: now,
    heartbeatAt: now,
    interests: { scopes: [], negotiations: [] },
    subscribedTopics: [],
    pid: process.pid,
    startTime: observeProcess(process.pid).startTime,
    ...overrides,
  } as H2ASession;
}

describe('session seal (rc.18)', () => {
  it('seals its own live launch and proves it back', () => {
    const keys = keypair();
    const sealed = sealSession(row(), { instance: INSTANCE, privateKeyPem: keys.privateKeyPem });
    expect(sealed.attachmentSeal?.by).toBe(INSTANCE);
    const launch = sealedLaunch(sealed, keys.publicKeyPem);
    expect(launch).toEqual(liveProcessLaunch(sealed));
    expect(launch?.pid).toBe(process.pid);
  });

  it('refuses a foreign key, a replayed row and a stale start time', () => {
    const keys = keypair();
    const other = keypair();
    const sealed = sealSession(row(), { instance: INSTANCE, privateKeyPem: keys.privateKeyPem });
    expect(sealedLaunch(sealed, other.publicKeyPem)).toBeUndefined();
    expect(sealedLaunch({ ...sealed, sessionId: 'sess:replay' }, keys.publicKeyPem)).toBeUndefined();
    // A start time the live process does not have names no launch.
    const stale = row({ startTime: (observeProcess(process.pid).startTime ?? 0) + 1 });
    expect(sealSession(stale, { instance: INSTANCE, privateKeyPem: keys.privateKeyPem }).attachmentSeal)
      .toBeUndefined();
    expect(liveProcessLaunch(stale)).toBeUndefined();
  });

  it('leaves unattached, mirrored and unsigned rows unsealed', () => {
    const keys = keypair();
    const signer = { instance: INSTANCE, privateKeyPem: keys.privateKeyPem };
    const { attachmentId: _att, ...unattached } = row();
    expect(sealSession(unattached as H2ASession, signer).attachmentSeal).toBeUndefined();
    expect(sealSession(row({ mirroredAt: new Date().toISOString() }), signer).attachmentSeal).toBeUndefined();
    expect(sealSession(row(), undefined).attachmentSeal).toBeUndefined();
    expect(
      sealSession(row(), { instance: 'muse:other:bbbbbbbbbbbb', privateKeyPem: keys.privateKeyPem })
        .attachmentSeal,
    ).toBeUndefined();
  });

  it('withholds the seal (and the attachment) at the mirror send boundary', () => {
    expect(MIRROR_PRESENCE_PLAN.attachmentSeal).toEqual({ kind: 'withhold', because: 'process-identity' });
    const baited = row({
      attachmentSeal: { by: 'claude:bait', alg: 'ed25519', value: 'BAITSEAL' },
    });
    const sent = sanitizePresenceForMirror(baited) as unknown as Record<string, unknown>;
    expect('attachmentSeal' in sent).toBe(false);
    expect('attachmentId' in sent).toBe(false);
    expect('pid' in sent).toBe(false);
    expect(sent.sessionId).toBe('sess:seal-fixture');
    expect(sent.instance).toBe(INSTANCE);
    expect(JSON.stringify(sent)).not.toContain('BAITSEAL');
  });
});

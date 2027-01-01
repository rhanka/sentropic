import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enrollmentFailure } from '../../src/workstation/cluster-enroll/messages.js';
import { SentropicPublishError } from '../../src/workstation/enrolment-client/publish-errors.js';
import { LockTimeoutError } from '../../src/workstation/shared/locks.js';
import { LocalRefusal } from '../../src/workstation/local/server.js';
import { signIn } from '../../src/workstation/cluster-enroll/sign-in.js';
import type { RemoteClientProfile } from '../../src/workstation/profile/schema.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const tempDir = () => {
  const root = mkdtempSync(join(tmpdir(), 'enroll-fix-'));
  roots.push(root);
  return root;
};

const profile = (overrides: Partial<RemoteClientProfile> = {}): RemoteClientProfile => ({
  version: 1, profile: 'enterprise', clusterId: 'test-site', meshId: 'mesh', tenantId: 'sentropic',
  publicOrigin: 'https://remote.example.test', issuer: 'https://identity.example.test',
  trunkUrl: 'wss://remote.example.test/trunk/v1', subjectClaim: 'sub', oauthClientId: 'workstation-client',
  audience: 'https://remote.example.test', scopes: ['openid'], revision: 0,
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(), ...overrides,
});

describe('enrollment failure sentences', () => {
  it('names another running enrollment when the record lock times out', () => {
    const error = new LockTimeoutError('/tmp/x/enrolment-record.lock', undefined, 5_000);
    expect(enrollmentFailure(error, false)).toBe('Another enrollment is running for this workstation.');
    expect(enrollmentFailure(error, true)).toBe('Une autre inscription est en cours pour ce poste de travail.');
  });

  it('names the file to remove when the active record is damaged', () => {
    const refusal = new LocalRefusal('remote-pairing-invalid');
    expect(enrollmentFailure(refusal, false)).toContain('enrolment-record.json');
    expect(enrollmentFailure(refusal, true)).toContain('enrolment-record.json');
  });

  it('gives the home directory its own sentence', () => {
    const refusal = new LocalRefusal('remote-home-required');
    expect(enrollmentFailure(refusal, false)).not.toBe(
      'Enrollment failed while checking or saving workstation data.');
    expect(enrollmentFailure(refusal, true)).not.toBe(
      'La vérification ou l’enregistrement des données du poste a échoué.');
  });

  it('says that an answer of the sign-in service cannot be used', () => {
    const error = new SentropicPublishError('discovery', 'the authorization server does not advertise PKCE S256');
    expect(enrollmentFailure(error, false)).toBe('The sign-in service sent an answer that cannot be used.');
    expect(enrollmentFailure(error, true)).toBe('Le service de connexion a envoyé une réponse inutilisable.');
  });

  it('says the sign-in service is unreachable instead of expired for discovery and token timeouts', () => {
    for (const code of ['discovery', 'token'] as const) {
      const error = new SentropicPublishError(code, `${code}: the request failed (network error or timeout)`);
      const sentence = enrollmentFailure(error, false);
      expect(sentence).not.toBe('The sign-in expired.');
      expect(sentence).not.toBe('The authorization server refused sign-in.');
      expect(sentence).toMatch(/network|unreachable|timeout/i);
    }
  });

  it('says the sign-in service is unreachable when the discovery fetch itself times out', () => {
    // AbortSignal.timeout rejects with a TimeoutError from the fetch leg.
    const error = new DOMException('The operation timed out', 'TimeoutError');
    expect(enrollmentFailure(error, false)).toMatch(/network|unreachable|timeout/i);
    expect(enrollmentFailure(error, false)).not.toBe('The sign-in expired.');
  });

  it('keeps the expired sentence for a sign-in that was not finished in time', () => {
    const error = new SentropicPublishError('timeout', 'no sign-in response arrived within 180 s');
    expect(enrollmentFailure(error, false)).toBe('The sign-in expired.');
    expect(enrollmentFailure(error, true)).toBe('La connexion a expiré.');
  });
});

describe('phone paste address check', () => {
  const issuer = 'https://identity.example.test';
  const discoveryDoc = {
    issuer,
    authorization_endpoint: issuer + '/authorize',
    token_endpoint: issuer + '/token',
    code_challenge_methods_supported: ['S256'],
  };
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'EdDSA' };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const accessToken = () => {
    const encoded = encode({ alg: 'EdDSA', kid: jwk.kid, typ: 'JWT' }) + '.' + encode({
      iss: issuer, sub: 'user-1', aud: 'https://remote.example.test', client_id: 'workstation-client',
      exp: Math.floor(Date.now() / 1000) + 300, scope: 'openid',
    });
    return encoded + '.' + sign(null, Buffer.from(encoded), privateKey).toString('base64url');
  };

  it('fetches the pasted address through the injected fetch with a 15-second limit', async () => {
    const dir = tempDir();
    const nativeFetch = globalThis.fetch;
    const seen: { url: string; signal?: AbortSignal }[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      seen.push({ url, signal: init?.signal ?? undefined });
      if (url.includes('/.well-known/oauth-authorization-server')) {
        return Response.json(discoveryDoc);
      }
      if (url.startsWith(issuer + '/authorize?')) {
        return new Response(null, { status: 302, headers: { location: issuer + '/auth/login' } });
      }
      if (url.includes('/token')) {
        return Response.json({ access_token: accessToken(), token_type: 'Bearer', expires_in: 300 });
      }
      if (url.includes('127.0.0.1')) {
        // The paste leg must reach the real loopback receiver, as a phone browser would.
        return nativeFetch(input, init);
      }
      throw new Error('unexpected ' + url);
    });
    vi.stubGlobal('fetch', fetchImpl);
    // The pasted address alone settles the sign-in: no browser callback is typed locally.
    const shown: string[] = [];
    const session = await signIn(profile(), dir, fetchImpl, address => shown.push(address), {
      fresh: true,
      readPhoneCallback: async () => {
        const address = new URL(shown[0]!);
        const callback = new URL(address.searchParams.get('redirect_uri')!);
        callback.searchParams.set('state', address.searchParams.get('state')!);
        callback.searchParams.set('code', 'test-code');
        return callback.href;
      },
    });
    expect(session.userId).toBe('user-1');
    expect(session.cached).toBe(false);
    // The pasted address was fetched through the injected fetch, not a global one.
    const pasteFetch = seen.find(entry => entry.url.includes('127.0.0.1'));
    expect(pasteFetch).toBeDefined();
    const signal = pasteFetch!.signal!;
    expect(signal.aborted).toBe(false);
    // The paste leg carries its own 15-second limit, not the receiver's 180-second one.
    await expect(new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      setTimeout(() => reject(new Error('no abort within 16 s')), 16_000);
    })).rejects.toMatchObject({ name: 'TimeoutError' });
  }, 20_000);
});

import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { expect, onTestFinished, vi } from 'vitest';
import { mountEnrollment } from '../../../../remote/src/server/enrollment-routes.ts';
import { resolveNodeKeyDir } from '../../../src/workstation/enrolment-client/node-key.js';
import { makeAuthority, makeProof, SESSION } from '../../remote/enrolment-testkit.js';

export async function enrollmentSite() {
  const root = mkdtempSync(join(tmpdir(), 'cluster-enroll-'));
  const origin = 'https://remote.example.test';
  const secondOrigin = 'https://[2001:db8::2]:8443';
  const binding = { meshId: 'enterprise-remote', endpoint: 'wss://remote.example.test/trunk/v1' };
  const secondBinding = { meshId: 'another-remote', endpoint: 'wss://[2001:db8::2]:8443/trunk/v1' };
  const fixture = await makeAuthority({ binding });
  const second = await makeAuthority({ binding: secondBinding });
  const now = Date.now();
  fixture.clock.set(new Date(now).toISOString());
  second.clock.set(new Date(now).toISOString());
  const issuer = 'https://identity.example.test';
  const profile = {
    version: 1, profile: 'enterprise', clusterId: 'test-site', meshId: binding.meshId, tenantId: 'sentropic',
    publicOrigin: origin, issuer, trunkUrl: binding.endpoint, subjectClaim: 'sub', oauthClientId: 'workstation-client',
    audience: origin + '/enrolment/v1', scopes: ['openid'], revision: 0, expiresAt: new Date(now + 86_400_000).toISOString(),
  };
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'EdDSA' };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const tokenFor = (audience: string) => {
    const encoded = encode({ alg: 'EdDSA', kid: jwk.kid, typ: 'JWT' }) + '.' + encode({
      iss: issuer, sub: SESSION.userId, aud: audience, client_id: profile.oauthClientId,
      exp: Math.floor(now / 1000) + 300, scope: 'openid',
    });
    return encoded + '.' + sign(null, Buffer.from(encoded), privateKey).toString('base64url');
  };
  const accessToken = tokenFor(profile.audience);
  const mount = (at: string, site: typeof fixture, doc: typeof profile) => {
    const app = new Hono();
    const accepted = vi.fn();
    let live: (ReturnType<typeof makeProof> & { tokenIssuedAt: number }) | undefined;
    mountEnrollment(app, {
      authority: site.authority, ownerUserId: SESSION.userId, initialize: async () => {}, acceptRemote: accepted,
      serialized: (_ref: string, action: (tx: object) => unknown) => action({}),
    } as never, at, {
      verifyOwnerSession: async () => ({ ...SESSION, meshId: doc.meshId, tenantId: doc.tenantId }),
    } as never, {
      claims: new Map([[SESSION.siteSessionId, { ...SESSION, ...SESSION.assurance }]]),
      handle: { policy: { tenantId: doc.tenantId }, peekStepUpProof: () => live },
    } as never, {
      consumeStepUpProof: ({ targetId, purpose }: { targetId: string; purpose: string }) =>
        live?.targetId === targetId && live.purpose === purpose ? { ok: true, jti: live.jti } : { ok: false },
    } as never, {
      issuer: doc.issuer, clientId: doc.oauthClientId, audience: doc.audience, profile: () => JSON.stringify(doc),
    });
    return { app, async approve(ceremonyRef: string, code: string) {
      live = { ...makeProof(site, { targetId: ceremonyRef }), tokenIssuedAt: site.clock.nowSec() };
      const response = await app.request(at + '/api/v1/enrollment/approve', {
        method: 'POST', headers: { origin: at },
        body: new URLSearchParams({ ceremonyRef, code, service: 'remote' }),
      });
      expect(await response.json()).toEqual({ status: 'approved' });
      expect(accepted).toHaveBeenCalled();
    }, async deny(ceremonyRef: string, code: string) {
      live = { ...makeProof(site, { purpose: 'enrol-deny', targetId: ceremonyRef }), tokenIssuedAt: site.clock.nowSec() };
      const response = await app.request(at + '/api/v1/enrollment/deny', {
        method: 'POST', headers: { origin: at },
        body: new URLSearchParams({ ceremonyRef, code }),
      });
      expect(await response.json()).toEqual({ status: 'denied' });
    } };
  };
  const firstSite = mount(origin, fixture, profile);
  const secondSite = mount(secondOrigin, second, {
    ...profile, clusterId: 'another-site', publicOrigin: secondOrigin, audience: secondOrigin + '/enrolment/v1',
    meshId: secondBinding.meshId, trunkUrl: secondBinding.endpoint,
  });
  const envFor = (name: string) => ({
    HOME: join(root, name), XDG_CONFIG_HOME: join(root, name, 'config'), XDG_STATE_HOME: join(root, name, 'state'),
    XDG_RUNTIME_DIR: join(root, name, 'runtime'), H2A_ROOT: join(root, name, 'h2a'),
  });
  const env = envFor('isolated');
  const other = envFor('other');
  const dir = resolveNodeKeyDir({ env });
  const otherDir = resolveNodeKeyDir({ env: other });
  const nativeFetch = globalThis.fetch;
  let exchanges = 0;
  let issuerAvailable = true;
  const authorizeRequests: URL[] = [];
  let authorize = (_url: URL, _init?: RequestInit): Response | Promise<Response> =>
    new Response(null, { status: 302, headers: { location: issuer + '/auth/login?continue=sealed' } });
  const network = async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.href === issuer + '/.well-known/jwks.json') {
      return issuerAvailable ? Response.json({ keys: [jwk] }) : new Response(null, { status: 503 });
    }
    if (url.pathname === '/.well-known/oauth-authorization-server' && url.origin === issuer) {
      return Response.json({
        issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (url.origin + url.pathname === issuer + '/authorize') {
      expect(init?.redirect).toBe('manual');
      authorizeRequests.push(url);
      return authorize(url, init);
    }
    if (url.href === issuer + '/token') {
      exchanges += 1;
      const form = new URLSearchParams(String(init?.body));
      expect(form.get('code')).toBe('test-code');
      expect(form.get('code_verifier')).toBeTruthy();
      return Response.json({ access_token: tokenFor(form.get('resource')!), token_type: 'Bearer', expires_in: 300 });
    }
    if (url.origin === origin) return firstSite.app.request(input, init);
    if (url.origin === secondOrigin) return secondSite.app.request(input, init);
    if (url.hostname === '127.0.0.1') return nativeFetch(input, init);
    throw new Error('Unexpected network request');
  };
  vi.stubGlobal('fetch', network);
  onTestFinished(() => {
    vi.unstubAllGlobals();
    fixture.close();
    second.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { origin, secondOrigin, firstSite, secondSite, issuer, profile, accessToken, env, other, dir, otherDir, network,
    exchanges: () => exchanges, setIssuerAvailable(value: boolean) { issuerAvailable = value; },
    authorizeRequests, answerAuthorize(answer: typeof authorize) { authorize = answer; },
    advanceClockMs(ms: number) { fixture.clock.advanceMs(ms); second.clock.advanceMs(ms); } };
}

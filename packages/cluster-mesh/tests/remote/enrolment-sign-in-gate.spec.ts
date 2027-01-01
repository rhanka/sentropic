import { generateKeyPairSync, sign } from 'node:crypto';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@sentropic/cluster-mesh/node-enrolment', () => import('../../src/node-enrolment/index.js'));

import { mountEnrollment } from '../../../remote/src/server/enrollment-routes.ts';
import {
  CLIENT_META,
  SESSION,
  USER_ID,
  makeAuthority,
  makeKey,
  type AuthorityFixture,
  type TestKey,
} from './enrolment-testkit.js';
import { signEnrolmentPayload } from '../../src/node-enrolment/index.js';

const ORIGIN = 'https://remote.example.test';
const ISSUER = 'https://identity.example.test';
const TENANT = 'sentropic';
const CLIENT_ID = 'workstation-client';

const roots: AuthorityFixture[] = [];
afterEach(() => {
  for (const fixture of roots.splice(0)) fixture.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'EdDSA' };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

interface TokenClaims {
  iss?: string;
  sub?: string;
  aud?: string;
  client_id?: string;
  tid?: string;
  exp?: number;
  cnf?: unknown;
}

const tokenFor = (claims: TokenClaims = {}) => {
  const now = Math.floor(Date.now() / 1000);
  const encoded = encode({ alg: 'EdDSA', kid: jwk.kid, typ: 'JWT' }) + '.' + encode({
    iss: ISSUER, sub: USER_ID, aud: ORIGIN, client_id: CLIENT_ID, exp: now + 300, ...claims,
  });
  return encoded + '.' + sign(null, Buffer.from(encoded), privateKey).toString('base64url');
};

const profileDoc = {
  version: 1, profile: 'enterprise', clusterId: 'test-site', meshId: 'remote-prod',
  tenantId: TENANT, publicOrigin: ORIGIN, issuer: ISSUER,
  trunkUrl: 'wss://remote.sent-tech.ca/trunk/v1', subjectClaim: 'sub', oauthClientId: CLIENT_ID,
  audience: ORIGIN, scopes: ['openid'], revision: 0,
  expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
};

const signedOpenBody = (fixture: AuthorityFixture, key: TestKey, overrides: Record<string, unknown> = {}) => {
  const core = {
    meshId: 'remote-prod',
    endpoint: 'wss://remote.sent-tech.ca/trunk/v1',
    tenantId: TENANT,
    userId: USER_ID,
    nodeId: 'node-http',
    publicKey: key.publicKey,
    deviceName: 'http-laptop',
    clientMeta: CLIENT_META,
    usages: ['sessions.observe', 'sessions.operate'],
    workspaceScope: 'personal',
    instances: [],
    ...overrides,
  };
  return { ...core, sig: signEnrolmentPayload(key.privateKey, fixture.authority.ceremonyOpenPayload(core)) };
};

const mount = async (options: { withProfile?: boolean; jwksStatus?: number } = {}) => {
  const fixture = await makeAuthority();
  roots.push(fixture);
  const app = new Hono();
  let jwksFetches = 0;
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url === ISSUER + '/.well-known/jwks.json') {
      jwksFetches += 1;
      return options.jwksStatus === 503
        ? new Response(null, { status: 503 })
        : Response.json({ keys: [jwk] });
    }
    return nativeFetch(input as never, init);
  });
  mountEnrollment(app, {
    authority: fixture.authority, ownerUserId: USER_ID, initialize: async () => {},
    acceptRemote: vi.fn(),
    serialized: (_ref: string, action: (tx: object) => unknown) => action({}),
  } as never, ORIGIN, {
    verifyOwnerSession: async () => ({ ...SESSION, meshId: 'remote-prod', tenantId: TENANT }),
  } as never, {
    claims: new Map([[SESSION.siteSessionId, { ...SESSION, ...SESSION.assurance }]]),
    handle: { policy: { tenantId: TENANT }, peekStepUpProof: () => undefined },
  } as never, {} as never,
  options.withProfile === false ? undefined : {
    bytes: JSON.stringify(profileDoc), clusterId: profileDoc.clusterId, sha256: '', command: '',
  });
  const open = (body: unknown, authorization?: string) => app.request(ORIGIN + '/enrolment/v1/ceremony/open', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(authorization === undefined ? {} : { authorization }),
    },
    body: JSON.stringify(body),
  });
  return { fixture, open, jwksFetches: () => jwksFetches };
};

describe('ceremony open requires the workstation sign-in when a profile is configured', () => {
  it('refuses an open without a bearer with 401 workstation-sign-in-refused', async () => {
    const { fixture, open, jwksFetches } = await mount();
    const response = await open(signedOpenBody(fixture, makeKey()));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ code: 'workstation-sign-in-refused' });
    expect(jwksFetches()).toBe(0);
  });

  it('opens with a verified workstation sign-in', async () => {
    const { fixture, open } = await mount();
    const response = await open(signedOpenBody(fixture, makeKey()), `Bearer ${tokenFor()}`);
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(typeof body.ceremonyRef).toBe('string');
  });

  it('keeps the present behaviour on a site without a profile', async () => {
    const { fixture, open } = await mount({ withProfile: false });
    const response = await open(signedOpenBody(fixture, makeKey()));
    expect(response.status).toBe(200);
  });

  it('answers 503 issuer-unavailable when the issuer cannot serve its keys', async () => {
    const { fixture, open } = await mount({ jwksStatus: 503 });
    const response = await open(signedOpenBody(fixture, makeKey()), `Bearer ${tokenFor()}`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: 'issuer-unavailable' });
  });
});

describe('ceremony open refuses a token with another subject, client, audience, tenant or expiry', () => {
  const cases: [string, TokenClaims][] = [
    ['another subject', { sub: 'user-2' }],
    ['another client', { client_id: 'someone-else' }],
    ['another audience', { aud: 'https://other.example.test' }],
    ['another tenant', { tid: 'other-tenant' }],
    ['an expired token', { exp: Math.floor(Date.now() / 1000) - 60 }],
    ['a DPoP-bound token', { cnf: { jkt: 'thumbprint' } }],
  ];
  for (const [name, claims] of cases) {
    it(`refuses ${name} with 401 workstation-sign-in-refused`, async () => {
      const { fixture, open } = await mount();
      const response = await open(signedOpenBody(fixture, makeKey()), `Bearer ${tokenFor(claims)}`);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ code: 'workstation-sign-in-refused' });
    });
  }

  it('accepts a token whose tenant matches', async () => {
    const { fixture, open } = await mount();
    const response = await open(signedOpenBody(fixture, makeKey()), `Bearer ${tokenFor({ tid: TENANT })}`);
    expect(response.status).toBe(200);
  });
});

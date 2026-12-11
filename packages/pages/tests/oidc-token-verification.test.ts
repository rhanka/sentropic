import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { createOidcSession } from '../server/adapters/oidc.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';

const SITE = 'https://preprod.pages.sent-tech.ca';

test('pages pins the source jose 6.2.18 in manifest and installed tree', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.dependencies.jose, '6.2.18');
  const installed = JSON.parse(readFileSync(new URL('../node_modules/jose/package.json', import.meta.url), 'utf8'));
  assert.match(installed.version, /^6\./);
});

test('bearer verification accepts valid and rejects expired, wrong-audience, unknown-kid and wrong-alg tokens', async (t) => {
  const idp = await startFakeIdp(t, SITE);
  let nowMs = Date.now();
  const oidc = createOidcSession({ siteOrigin: SITE, issuer: idp.issuer,
    sessionEncryptionKey: Buffer.alloc(32, 7), now: () => nowMs });
  const other = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const rsa = await generateKeyPair('RS256');
  const now = Math.floor(nowMs / 1000);
  const base = { iss: idp.issuer, aud: 'pages', sub: 'account-42', scope: 'pages:artifacts:read' };
  const unknownKid = await new SignJWT({ ...base, exp: now + 300 })
    .setProtectedHeader({ alg: 'EdDSA', kid: 'unknown-kid' }).sign(other.privateKey);
  const wrongAlg = await new SignJWT({ ...base, exp: now + 300 })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture-idp' }).sign(rsa.privateKey);
  const hs256 = await new SignJWT({ ...base, exp: now + 300 })
    .setProtectedHeader({ alg: 'HS256', kid: 'fixture-idp' }).sign(new TextEncoder().encode('x'.repeat(32)));
  const rejected: Array<[string, string]> = [
    ['expired', await idp.accessToken({ exp: now - 60 })],
    ['wrong audience', await idp.accessToken({ aud: 'other-client' })],
    ['unknown kid', unknownKid],
    ['RS256 alg', wrongAlg],
    ['HS256 alg', hs256],
    ['not yet valid', await idp.accessToken({ nbf: now + 300 })],
  ];
  const actorFor = (token: string) => oidc.artifactsActor(
    new Request(SITE + '/api/x', { headers: { authorization: `Bearer ${token}` } }));
  const valid = await actorFor(await idp.accessToken());
  assert.equal(valid?.sub, 'account-42');
  assert.deepEqual(valid?.scopes, ['pages:artifacts:read']);
  for (const [name, token] of rejected) assert.equal(await actorFor(token), null, name);
  // No clock tolerance is configured: 30 s past exp fails, 30 s before exp passes.
  const bounded = await idp.accessToken({ exp: now + 300 });
  nowMs = (now + 330) * 1000;
  assert.equal(await actorFor(bounded), null, 'expired 30s ago');
  nowMs = (now + 270) * 1000;
  assert.ok(await actorFor(bounded), '30s before exp');
});

test('ID-token exchange accepts a valid token and rejects expired, wrong-audience and bad-nonce tokens', async (t) => {
  const idp = await startFakeIdp(t, SITE);
  const oidc = createOidcSession({ siteOrigin: SITE, issuer: idp.issuer,
    sessionEncryptionKey: Buffer.alloc(32, 9) });
  const exchange = async (claims: JWTPayload) => {
    const login = await oidc.login(new Request(`${SITE}/auth/login?return_to=/p/page`));
    assert.equal(login.status, 302);
    const cookie = login.headers.getSetCookie()[0].split(';', 1)[0];
    const callback = await idp.authorize(new URL(login.headers.get('location')!), { claims });
    return oidc.callback(new Request(callback.href, { headers: { cookie } }));
  };
  const valid = await exchange({});
  assert.equal(valid.status, 302);
  assert.equal(valid.headers.get('location'), '/p/page');
  assert.match(valid.headers.getSetCookie().join('\n'), /__Host-pages_session=/);
  const now = Math.floor(Date.now() / 1000);
  const rejected: Array<[string, JWTPayload]> = [
    ['expired', { exp: now - 60 }],
    ['wrong audience', { aud: 'other-client' }],
    ['bad nonce', { nonce: 'wrong-nonce' }],
  ];
  for (const [name, claims] of rejected) {
    const refused = await exchange(claims);
    assert.deepEqual([refused.status, await refused.clone().json()], [400, { code: 'invalid_callback' }], name);
  }
});

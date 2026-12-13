import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import { McpAuthError } from '@sentropic/mcp-auth';
import { verifyAccessToken, type TokenKeySource } from '@sentropic/oauth-verify';
import { createPagesMcpAuth, verifyPagesMcpActor } from '../server/v1/mcp-auth.ts';

const SITE = 'https://preprod.pages.sent-tech.ca';
const ISSUER = 'https://auth.example.test';
const RESOURCE = SITE + '/api/v1/mcp/apps/pages';
const KEY_ID = 'boundary-key';

// Pages resolves jose from its own tree; oauth-verify resolves jose from its
// location. In the standalone image lock both are the single installed copy;
// in the shipped workspace install pages keeps nested jose 6 while
// oauth-verify uses the hoisted jose 5. Production wiring never hands a
// pages-jose key to oauth-verify: the pages MCP auth takes its key source
// from oauth-verify itself (remote JWKS), and pages' own jose use decodes
// only the protected header alg.
const pagesJosePath = createRequire(import.meta.url).resolve('jose');
// Resolve from oauth-verify's real location: Node loads symlinked workspace
// packages by realpath, so its jose import starts from packages/oauth-verify.
// The link lives nested under pages in the standalone lock and at the root in
// the workspace install; take the first candidate that exists.
const oauthPkgCandidates = [
  new URL('../node_modules/@sentropic/oauth-verify/package.json', import.meta.url),
  new URL('../../../node_modules/@sentropic/oauth-verify/package.json', import.meta.url),
];
const oauthPkg = oauthPkgCandidates.find((candidate) => existsSync(candidate));
if (!oauthPkg) throw new Error('@sentropic/oauth-verify package.json not found in either topology');
const oauthRequire = createRequire(realpathSync(oauthPkg));
const oauthJosePath = oauthRequire.resolve('jose');
const joseOauth = (await import(pathToFileURL(oauthJosePath).href)) as typeof import('jose');

function joseVersion(entryPath: string): string {
  let dir = dirname(entryPath);
  for (let depth = 0; depth < 8; depth++) {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string; version?: string };
      if (manifest.name === 'jose' && manifest.version) return manifest.version;
    } catch { /* keep walking up */ }
    dir = dirname(dir);
  }
  throw new Error(`jose package.json not found above ${entryPath}`);
}

// A JWKS endpoint on the loopback interface, instrumented with a hit counter:
// the production key source is `fromRemoteJwks`, so a verification result is
// only meaningful together with whether that endpoint was actually consulted.
async function serveJwks(jwk: JsonWebKey & { kid: string }): Promise<{ uri: string; hits: () => number; close: () => Promise<void> }> {
  let hits = 0;
  const server = createServer((_request, response) => {
    hits += 1;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ keys: [jwk] }));
  });
  const close = () => new Promise<void>((resolve) => { server.close(() => resolve()); });
  try {
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('JWKS server did not bind a TCP port');
    return { uri: `http://127.0.0.1:${address.port}/.well-known/jwks.json`, hits: () => hits, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function signWith(privateKey: CryptoKey): Promise<string> {
  return new SignJWT({ scope: 'pages:artifacts:read' })
    .setProtectedHeader({ alg: 'EdDSA', kid: KEY_ID })
    .setIssuer(ISSUER).setAudience(RESOURCE).setSubject('user-1').setExpirationTime('5m')
    .sign(privateKey);
}

test('tokens signed with the pages jose copy verify through oauth-verify', async () => {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const keySource: TokenKeySource = { async resolveKey({ kid }) {
    if (kid !== KEY_ID) throw new Error(`unknown kid ${kid ?? ''}`);
    return publicKey;
  } };
  const token = await signWith(privateKey);
  const claims = await verifyAccessToken({ token, keySource, issuer: ISSUER, audience: RESOURCE });
  assert.equal(claims.sub, 'user-1');
});

test('keys from the oauth-verify jose copy verify with the pages jose copy', async () => {
  const { publicKey, privateKey } = await joseOauth.generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const token = await new joseOauth.SignJWT({ scope: 'pages:artifacts:read' })
    .setProtectedHeader({ alg: 'EdDSA', kid: KEY_ID })
    .setIssuer(ISSUER).setAudience(RESOURCE).setSubject('user-1').setExpirationTime('5m')
    .sign(privateKey);
  const { payload } = await jwtVerify(token, publicKey, { issuer: ISSUER, audience: RESOURCE });
  assert.equal(payload.sub, 'user-1');
});

test('production MCP wiring accepts a token signed by the key its JWKS publishes', async () => {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const jwks = await serveJwks({ ...await exportJWK(publicKey), kid: KEY_ID, alg: 'EdDSA', use: 'sig' });
  try {
    const { mcp, resource } = createPagesMcpAuth({ siteOrigin: SITE, oidcIssuer: ISSUER,
      env: { PAGES_MCP_JWKS_URI: jwks.uri } });
    const request = new Request(resource, { headers: { authorization: `Bearer ${await signWith(privateKey)}` } });
    const actor = await verifyPagesMcpActor(mcp, request);
    assert.equal(actor.sub, 'user-1');
    assert.equal(actor.iss, ISSUER);
    assert.deepEqual(actor.scopes, ['pages:artifacts:read']);
    assert.ok(jwks.hits() > 0, 'the production key source must consult the JWKS endpoint');
  } finally {
    await jwks.close();
  }
});

test('production MCP wiring rejects a token whose signing key the JWKS does not publish', async () => {
  const published = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const foreign = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const jwks = await serveJwks({ ...await exportJWK(published.publicKey), kid: KEY_ID, alg: 'EdDSA', use: 'sig' });
  try {
    const { mcp, resource } = createPagesMcpAuth({ siteOrigin: SITE, oidcIssuer: ISSUER,
      env: { PAGES_MCP_JWKS_URI: jwks.uri } });
    const request = new Request(resource, { headers: { authorization: `Bearer ${await signWith(foreign.privateKey)}` } });
    await assert.rejects(verifyPagesMcpActor(mcp, request), (error: unknown) => {
      assert.ok(error instanceof McpAuthError);
      assert.equal(error.status, 401);
      // The JWKS answered, so the rejection is the signature check, not a resolution outage.
      assert.match(error.message, /Access token is invalid, expired, or has the wrong issuer or audience/);
      return true;
    });
    assert.ok(jwks.hits() > 0, 'a key-mismatch rejection must still have fetched the JWKS');
  } finally {
    await jwks.close();
  }
});

test('production MCP wiring reports an unreachable JWKS as a key-resolution failure', async () => {
  const { privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const { mcp, resource } = createPagesMcpAuth({ siteOrigin: SITE, oidcIssuer: ISSUER,
    env: { PAGES_MCP_JWKS_URI: 'http://127.0.0.1:1/jwks.json' } });
  const request = new Request(resource, { headers: { authorization: `Bearer ${await signWith(privateKey)}` } });
  await assert.rejects(verifyPagesMcpActor(mcp, request), (error: unknown) => {
    assert.ok(error instanceof McpAuthError);
    assert.equal(error.status, 401);
    assert.match(error.message, /Unable to resolve signing key from remote JWKS/);
    return true;
  });
});

test('workspace topology installs hoisted jose 5 for oauth-verify and nested jose 6 for pages', {
  skip: process.env.PAGES_WORKSPACE_TOPOLOGY ? false : 'standalone topology has a single jose copy',
}, () => {
  assert.notEqual(pagesJosePath, oauthJosePath);
  assert.match(joseVersion(pagesJosePath), /^6\./);
  assert.match(joseVersion(oauthJosePath), /^5\./);
});

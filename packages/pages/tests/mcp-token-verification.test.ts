import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPair, SignJWT } from 'jose';
import { TokenVerifyError, type TokenKeySource } from '@sentropic/oauth-verify';
import { McpAuthError } from '@sentropic/mcp-auth';
import { createPagesMcpAuth, verifyPagesMcpActor } from '../server/v1/mcp-auth.ts';

const SITE = 'https://preprod.pages.sent-tech.ca';
const ISSUER = 'https://auth.example.test';
const RESOURCE = SITE + '/api/v1/mcp/apps/pages';
const KEY_ID = 'mcp-test-key';
const READ = 'pages:artifacts:read';

test('MCP verification accepts valid and rejects expired, wrong-audience, unknown-kid and wrong-alg tokens', async () => {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const rsa = await generateKeyPair('RS256');
  const keySource: TokenKeySource = {
    async resolveKey({ kid }) {
      if (kid !== KEY_ID) throw new TokenVerifyError(`unknown kid ${kid ?? ''}`);
      return publicKey;
    },
  };
  const { mcp } = createPagesMcpAuth({ siteOrigin: SITE, oidcIssuer: ISSUER, env: {}, keySource });
  const sign = (mutate: (jwt: SignJWT) => SignJWT, key: typeof privateKey | typeof rsa.privateKey = privateKey) =>
    mutate(new SignJWT({ scope: READ }).setIssuer(ISSUER).setAudience(RESOURCE)
      .setSubject('user-1').setExpirationTime('5m')).sign(key);
  const bearer = (token: string) => new Request(RESOURCE, { headers: { authorization: `Bearer ${token}` } });
  const valid = await verifyPagesMcpActor(mcp, bearer(await sign((jwt) =>
    jwt.setProtectedHeader({ alg: 'EdDSA', kid: KEY_ID }))));
  assert.equal(valid.sub, 'user-1');
  assert.deepEqual(valid.scopes, [READ]);
  const rejected: Array<[string, string]> = [
    ['expired', await sign((jwt) => jwt.setProtectedHeader({ alg: 'EdDSA', kid: KEY_ID })
      .setExpirationTime(new Date(Date.now() - 60_000)))],
    ['wrong audience', await sign((jwt) => jwt.setProtectedHeader({ alg: 'EdDSA', kid: KEY_ID })
      .setAudience('https://other.example.test'))],
    ['unknown kid', await sign((jwt) => jwt.setProtectedHeader({ alg: 'EdDSA', kid: 'unknown-kid' }))],
    ['RS256 alg', await sign((jwt) => jwt.setProtectedHeader({ alg: 'RS256', kid: KEY_ID }), rsa.privateKey)],
    ['no exp', await new SignJWT({ scope: READ }).setProtectedHeader({ alg: 'EdDSA', kid: KEY_ID })
      .setIssuer(ISSUER).setAudience(RESOURCE).setSubject('user-1').sign(privateKey)],
  ];
  for (const [name, token] of rejected) {
    await assert.rejects(verifyPagesMcpActor(mcp, bearer(token)), (error: unknown) => {
      assert.ok(error instanceof McpAuthError, name);
      assert.equal(error.status, 401, name);
      return true;
    }, name);
  }
});

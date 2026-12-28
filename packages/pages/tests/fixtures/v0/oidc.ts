import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type ServerOptions } from 'node:https';
import type { TestContext } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';

export const AUTHORIZE = '/api/v1/auth/oauth/authorize';
export const END_SESSION = '/api/v1/auth/oauth/end_session';

const TOKEN = '/api/v1/auth/oauth/token';
const JWKS = '/.well-known/jwks.json';
const KEY_ID = 'fixture-idp';

type TokenOptions = { claims?: Partial<JWTPayload>; wrongSignature?: boolean };
type Grant = { challenge: string; nonce: string; options?: TokenOptions };

export async function startFakeIdp(t: TestContext, siteOrigin: string, port = 0, claimsSupported?: string[], tls?: ServerOptions) {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const jwk = { ...await exportJWK(publicKey), alg: 'EdDSA', kid: KEY_ID, use: 'sig' };
  const callbackUri = `${siteOrigin}/auth/oauth/callback`;
  const logoutDoneUri = `${siteOrigin}/auth/logout/done`;
  const grants = new Map<string, Grant>();
  let tokenRequests = 0;
  let issuer: string;

  async function serve(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', issuer);
    const query = url.searchParams;
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    };

    if (url.pathname === '/.well-known/openid-configuration' && req.method === 'GET') {
      json({
        issuer, authorization_endpoint: issuer + AUTHORIZE, token_endpoint: issuer + TOKEN,
        jwks_uri: issuer + JWKS, end_session_endpoint: issuer + END_SESSION,
        claims_supported: claimsSupported,
      });
    } else if (url.pathname === JWKS && req.method === 'GET') {
      json({ keys: [jwk] });
    } else if (url.pathname === AUTHORIZE && req.method === 'GET') {
      const challenge = query.get('code_challenge');
      const nonce = query.get('nonce');
      const state = query.get('state');
      if (query.get('client_id') !== 'pages' || query.get('redirect_uri') !== callbackUri ||
          query.get('response_type') !== 'code' || query.get('scope') !== 'openid profile email' ||
          query.get('code_challenge_method') !== 'S256' || query.has('prompt') || query.has('client_secret') ||
          !challenge || !nonce || !state) {
        return json({ error: 'invalid_request' }, 400);
      }
      const code = randomUUID();
      grants.set(code, { challenge, nonce });
      const callback = new URL(callbackUri);
      callback.search = new URLSearchParams({ code, state, iss: issuer }).toString();
      res.writeHead(302, { Location: callback.href }).end();
    } else if (url.pathname === TOKEN && req.method === 'POST') {
      tokenRequests += 1;
      req.setEncoding('utf8');
      let body = '';
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      const code = form.get('code') ?? '';
      const grant = grants.get(code);
      const verifier = form.get('code_verifier') ?? '';
      if (!grant || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
          createHash('sha256').update(verifier).digest('base64url') !== grant.challenge ||
          req.headers.authorization || req.headers['content-type'] !== 'application/x-www-form-urlencoded' ||
          form.get('grant_type') !== 'authorization_code' || form.get('client_id') !== 'pages' ||
          form.get('redirect_uri') !== callbackUri || form.has('client_secret')) {
        return json({ error: 'invalid_grant' }, 400);
      }
      grants.delete(code);
      const signer = grant.options?.wrongSignature
        ? (await generateKeyPair('EdDSA', { crv: 'Ed25519' })).privateKey
        : privateKey;
      const now = Math.floor(Date.now() / 1000);
      const token = await new SignJWT({
        iss: issuer, aud: 'pages', sub: 'account-42', nonce: grant.nonce, iat: now, exp: now + 300,
        email: 'Admin@Example.test', email_verified: true, name: 'Pages Tester', ...grant.options?.claims,
      }).setProtectedHeader({ alg: 'EdDSA', kid: KEY_ID }).sign(signer);
      json({ id_token: token, token_type: 'Bearer' });
    } else if (url.pathname === END_SESSION && req.method === 'GET' &&
        query.get('client_id') === 'pages' && query.get('post_logout_redirect_uri') === logoutDoneUri) {
      res.writeHead(302, { Location: logoutDoneUri }).end();
    } else {
      json({ error: 'not_found' }, 404);
    }
  }

  const listener = (req: IncomingMessage, res: ServerResponse) => {
    void serve(req, res).catch(() => res.writeHead(500).end());
  };
  const server = tls ? createHttpsServer(tls, listener) : createServer(listener);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  issuer = `${tls ? 'https' : 'http'}://127.0.0.1:${address.port}`;

  return {
    issuer,
    get tokenRequests() { return tokenRequests; },
    async accessToken(claims: JWTPayload = {}) {
      return new SignJWT({ iss: issuer, aud: 'pages', sub: 'account-42',
        exp: Math.floor(Date.now() / 1000) + 300, scope: 'pages:artifacts:read', ...claims })
        .setProtectedHeader({ alg: 'EdDSA', kid: KEY_ID }).sign(privateKey);
    },
    async authorize(url: URL, options?: TokenOptions) {
      const response = await fetch(url, { redirect: 'manual' });
      assert.equal(response.status, 302);
      const callback = new URL(response.headers.get('location')!);
      const grant = grants.get(callback.searchParams.get('code') ?? '');
      assert.ok(grant);
      grant.options = options;
      return callback;
    },
  };
}

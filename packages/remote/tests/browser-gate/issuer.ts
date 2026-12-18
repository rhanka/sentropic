// The tier identity provider, on its own origin. It answers the endpoints
// `@sentropic/auth-hono` pins under the issuer, checks what a real provider
// checks (client authentication, redirect URI, PKCE, single-use codes) and
// replaces the passkey prompt with one button.
import { createHash, generateKeyPairSync, randomUUID, sign, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { text } from 'node:stream/consumers';
import type { RecordEvent, Tier } from './tier.ts';

interface Authorization { readonly state: string; readonly nonce: string; readonly challenge: string }

const json = (response: ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
};
const base64url = (value: string | Uint8Array) => Buffer.from(value).toString('base64url');

export function createIssuer(tier: Tier, record: RecordEvent) {
  const keys = generateKeyPairSync('ed25519');
  const kid = 'gate-key-1';
  const jwk = { ...keys.publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid, use: 'sig' };
  const pending = new Map<string, Authorization>();
  const codes = new Map<string, Authorization>();
  const basic = Buffer.from('Basic ' + Buffer.from(`${tier.clientId}:${tier.clientSecret}`).toString('base64'));

  function idToken(nonce: string): string {
    const now = Math.floor(Date.now() / 1000);
    const input = [{ alg: 'EdDSA', kid, typ: 'JWT' }, {
      iss: tier.issuer, aud: tier.clientId, sub: tier.ownerUserId, tid: tier.tenantId, jti: randomUUID(), nonce,
      acr: 'urn:sentropic:loa:passkey-fresh', amr: ['hwk', 'user', 'mfa'], auth_time: now,
      email: 'owner@sentropic.test', email_verified: true, iat: now, exp: now + 600,
    }].map((part) => base64url(JSON.stringify(part))).join('.');
    return `${input}.${base64url(sign(null, Buffer.from(input), keys.privateKey))}`;
  }

  function authorize(query: URLSearchParams, response: ServerResponse): void {
    const expected = {
      client_id: tier.clientId, redirect_uri: tier.redirectUri, response_type: 'code',
      code_challenge_method: 'S256', tenant: tier.tenantId, prompt: 'login',
    };
    const [state, nonce, challenge] = ['state', 'nonce', 'code_challenge'].map((name) => query.get(name));
    if (Object.entries(expected).some(([name, value]) => query.get(name) !== value) || !state || !nonce || !challenge) {
      record('issuer-refused', { query: query.toString() });
      return json(response, 400, { error: 'invalid_request' });
    }
    const id = randomUUID();
    pending.set(id, { state, nonce, challenge });
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': `default-src 'none'; form-action 'self' ${tier.origin}; frame-ancestors 'none'`,
      'referrer-policy': 'no-referrer',
    }).end('<!doctype html><html lang="en"><head><title>Gate passkey</title></head><body><h1>Gate passkey confirmation</h1>' +
      `<form method="post" action="/gate/approve"><input type="hidden" name="id" value="${id}">` +
      '<button type="submit" id="gate-approve">Confirm the passkey</button></form></body></html>');
  }

  async function approve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const id = new URLSearchParams(await text(request)).get('id') ?? '';
    const authorization = pending.get(id);
    if (!authorization || !pending.delete(id)) return json(response, 400, { error: 'invalid_request' });
    const code = randomUUID();
    codes.set(code, authorization);
    record('issuer-approve');
    const location = new URL(tier.redirectUri);
    location.search = new URLSearchParams({ code, state: authorization.state }).toString();
    response.writeHead(303, { location: location.href, 'cache-control': 'no-store' }).end();
  }

  async function token(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const form = new URLSearchParams(await text(request));
    const code = form.get('code') ?? '';
    const authorization = codes.get(code);
    codes.delete(code);
    const presented = Buffer.from(request.headers.authorization ?? '');
    if (presented.length !== basic.length || !timingSafeEqual(presented, basic)) return json(response, 401, { error: 'invalid_client' });
    if (!authorization || form.get('grant_type') !== 'authorization_code' || form.get('redirect_uri') !== tier.redirectUri ||
        createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== authorization.challenge) {
      return json(response, 400, { error: 'invalid_grant' });
    }
    record('issuer-token');
    json(response, 200, { id_token: idToken(authorization.nonce), token_type: 'Bearer' });
  }

  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', tier.issuer);
    // The provider sets no cookie, so one here could only have leaked from Remote.
    if (request.headers.cookie !== undefined) record('issuer-saw-cookie');
    switch (`${request.method} ${url.pathname}`) {
      case 'GET /.well-known/openid-configuration': return json(response, 200, {
        issuer: tier.issuer,
        authorization_endpoint: `${tier.issuer}/api/v1/auth/oauth/authorize`,
        token_endpoint: `${tier.issuer}/api/v1/auth/oauth/token`,
        jwks_uri: `${tier.issuer}/.well-known/jwks.json`,
      });
      case 'GET /.well-known/jwks.json': return json(response, 200, { keys: [jwk] });
      case 'GET /api/v1/auth/oauth/authorize': return authorize(url.searchParams, response);
      case 'POST /gate/approve': return await approve(request, response);
      case 'POST /api/v1/auth/oauth/token': return await token(request, response);
      default: json(response, 404, { error: 'not_found' });
    }
  };
}

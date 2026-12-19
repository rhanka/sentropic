import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { createProductAuthenticator } from '../../src/routes/namespaces/product-auth';

const issuer = 'https://auth.example.org';
const resource = 'https://api.example.org/api/v1';
const key = new Uint8Array(32).fill(7);
const auth = createProductAuthenticator({ issuer, resource, keySource: { resolveKey: async () => key } });
const request = (token?: string) => new Request(resource + '/product/doctor', {
  headers: token ? { authorization: 'Bearer ' + token } : {},
});
const signed = async (claims = {}) => request(await new SignJWT({
  iss: issuer, aud: resource, sub: 'sub', tid: 'team', jti: 'token-id', client_id: 'h2a-cli',
  scope: 'product:read', ...claims,
}).setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(key));

describe('product API bearer verification', () => {
  it('returns the product challenge and versioned refusal on missing or invalid credentials', async () => {
    for (const req of [request(), request('invalid'), await signed({ iss: 'https://unknown.example' })]) {
      const result = await auth.authenticate(req);
      if (result.ok || result.kind !== 'challenge') throw new Error('Expected a challenge');
      expect(result.response.status).toBe(401);
      expect(result.response.headers.get('www-authenticate')).toBe(
        'Bearer realm="sentropic-product", resource_metadata="https://api.example.org/.well-known/oauth-protected-resource/api/v1"');
      expect(result.response.headers.get('cache-control')).toBe('no-store');
      expect(await result.response.json()).toMatchObject({ status: 'error', apiVersion: 'sentropic.product/v1' });
    }
  });

  it('denies a valid token with a foreign or multiple audiences or incomplete claims', async () => {
    for (const claims of [{ aud: resource + '/mcp' }, { aud: [resource, resource + '/mcp'] },
      { tid: undefined }, { sub: undefined }, { jti: undefined }]) {
      const result = await auth.authenticate(await signed(claims));
      if (result.ok || result.kind !== 'challenge') throw new Error('Expected a refusal');
      expect(result.response.status).toBe(403);
    }
  });

  it('keeps credential identifiers and checks required scopes after JWT verification', async () => {
    expect(await auth.authenticate(await signed())).toEqual({ ok: true, principal: {
      sub: 'sub', tid: 'team', jti: 'token-id', jkt: null, scopes: ['product:read'], clientId: 'h2a-cli',
    } });
    const pages = await signed({ scope: 'pages:artifacts:read' });
    expect(await auth.authenticate(pages)).toMatchObject({ ok: false, kind: 'scope', missing: ['product:read'] });
    expect(await auth.authenticate(pages, [])).toMatchObject({ ok: true });
  });
});

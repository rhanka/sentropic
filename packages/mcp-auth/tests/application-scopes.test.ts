import { describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { fromJwksPort } from '@sentropic/oauth-verify';

import { McpAuthError } from '../src/challenge.js';
import { createMcpAuth } from '../src/core.js';
import { isMcpScope } from '../src/scopes.js';

// 3-qualification: mcp-auth accepts Acme application scopes as opaque scope
// strings. No vocabulary restriction is invented here; issuance policy stays
// with the client/host. Tokens below are REALLY signed (EdDSA) and verified
// end-to-end through @sentropic/oauth-verify — no mocks in this file.

const RESOURCE = 'https://rs.example.test/mcp';
const AS = 'https://auth.sent-tech.ca';

const ACME_READ = 'acme:read';
const ACME_SEARCH = 'acme:search';
const ACME_DOCUMENTS_READ = 'acme:documents:read';

interface SigningKey {
  kid: string;
  alg: string;
  publicJwk: JWK;
  privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
}

const createSigningKey = async (kid = 'acme-qual-1'): Promise<SigningKey> => {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA');
  const publicJwk = { ...(await exportJWK(publicKey)), alg: 'EdDSA', kid, use: 'sig' };
  return { alg: 'EdDSA', kid, privateKey, publicJwk };
};

const keySourceFor = (keys: SigningKey[]) => {
  const provider = {
    async findKeyByKid(kid: string) {
      const match = keys.find((key) => key.kid === kid);
      return match ? { alg: match.alg, publicJwk: match.publicJwk } : null;
    },
    async getActiveKey() {
      return keys[0] ? { alg: keys[0].alg, publicJwk: keys[0].publicJwk } : null;
    },
  };
  return fromJwksPort(provider);
};

const signAcmeToken = async (
  key: SigningKey,
  options: {
    scope: string;
    audience?: string;
    issuer?: string;
    expiresInSec?: number;
    sub?: string;
    clientId?: string;
  },
): Promise<string> => {
  const nowSec = Math.floor(Date.now() / 1000);
  return new SignJWT({ client_id: options.clientId ?? 'acme-mcp', scope: options.scope })
    .setProtectedHeader({ alg: 'EdDSA', kid: key.kid })
    .setIssuedAt(nowSec)
    .setIssuer(options.issuer ?? AS)
    .setAudience(options.audience ?? RESOURCE)
    .setSubject(options.sub ?? 'acme-user-1')
    .setExpirationTime(nowSec + (options.expiresInSec ?? 600))
    .sign(key.privateKey);
};

const makeAcmeMcp = async () => {
  const key = await createSigningKey();
  const mcp = createMcpAuth({
    resource: RESOURCE,
    authorizationServers: [AS],
    scopesSupported: [ACME_READ, ACME_SEARCH, ACME_DOCUMENTS_READ],
    keySource: keySourceFor([key]),
  });
  return { key, mcp };
};

const acmeRequest = (token: string, init?: RequestInit): Request =>
  new Request(`${RESOURCE}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    ...init,
  });

describe('3-qualification — Acme-only grants are accepted without generic mcp:* scopes', () => {
  it('accepts an acme:read-only token for an acme:read operation', async () => {
    const { key, mcp } = await makeAcmeMcp();
    const token = await signAcmeToken(key, { scope: ACME_READ });
    const ctx = await mcp.verify(acmeRequest(token), { requiredScopes: [ACME_READ] });
    expect(ctx.sub).toBe('acme-user-1');
    expect(ctx.scopes).toEqual([ACME_READ]);
  });

  it('accepts an acme:search-only token for an acme:search operation', async () => {
    const { key, mcp } = await makeAcmeMcp();
    const token = await signAcmeToken(key, { scope: ACME_SEARCH });
    const ctx = await mcp.verify(acmeRequest(token), { requiredScopes: [ACME_SEARCH] });
    expect(ctx.scopes).toEqual([ACME_SEARCH]);
  });

  it('accepts an acme:documents:read-only token for a documents operation', async () => {
    const { key, mcp } = await makeAcmeMcp();
    const token = await signAcmeToken(key, { scope: ACME_DOCUMENTS_READ });
    const ctx = await mcp.verify(acmeRequest(token), { requiredScopes: [ACME_DOCUMENTS_READ] });
    expect(ctx.scopes).toEqual([ACME_DOCUMENTS_READ]);
  });

  it('grants each deployed tool its own single scope and refuses the other two', async () => {
    // Source of truth: spec-v2 §2 twelve-tool inventory (RS fixture ref 4dc37c8):
    // search tools require acme:search, read tools acme:read, document tools acme:documents:read.
    const toolScopes: Array<[string, string]> = [
      ['search_lots', ACME_SEARCH],
      ['get_lot_card', ACME_READ],
      ['search_signals', ACME_SEARCH],
      ['get_opportunity_dossier', ACME_READ],
      ['list_documents', ACME_DOCUMENTS_READ],
      ['read_document_excerpt', ACME_DOCUMENTS_READ],
      ['get_reglement_provenance', ACME_READ],
      ['query_zoning_events', ACME_READ],
      ['get_zones_geojson', ACME_READ],
      ['get_lots_geojson', ACME_READ],
      ['get_grille_pdf', ACME_DOCUMENTS_READ],
      ['get_pv_pdf', ACME_DOCUMENTS_READ],
    ];
    const allScopes = [ACME_READ, ACME_SEARCH, ACME_DOCUMENTS_READ];
    const { key, mcp } = await makeAcmeMcp();
    for (const [tool, scope] of toolScopes) {
      const grant = await signAcmeToken(key, { scope });
      const ctx = await mcp.verify(acmeRequest(grant), { requiredScopes: [scope] });
      expect(ctx.scopes, tool).toEqual([scope]);
      for (const other of allScopes.filter((s) => s !== scope)) {
        const refused = await signAcmeToken(key, { scope: other });
        const error = await mcp
          .verify(acmeRequest(refused), { requiredScopes: [scope] })
          .then(
            () => null,
            (e: unknown) => e,
          );
        expect(error, `${tool} with ${other}`).toBeInstanceOf(McpAuthError);
        expect(error, `${tool} with ${other}`).toMatchObject({
          status: 403,
          code: 'insufficient_scope',
        });
      }
    }
  });

  it('advertises the three Acme scopes in PRM scopes_supported when configured', async () => {
    const { mcp } = await makeAcmeMcp();
    expect(mcp.metadata().scopes_supported).toEqual(
      expect.arrayContaining([ACME_READ, ACME_SEARCH, ACME_DOCUMENTS_READ]),
    );
  });
});

describe('3-qualification — negatives fail closed', () => {
  it('returns 403 insufficient_scope when the Acme scope is missing', async () => {
    const { key, mcp } = await makeAcmeMcp();
    const token = await signAcmeToken(key, { scope: ACME_READ });
    const error = await mcp
      .verify(acmeRequest(token), { requiredScopes: [ACME_SEARCH] })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(McpAuthError);
    expect(error).toMatchObject({ status: 403, code: 'insufficient_scope' });
    const res = mcp.challenge(error);
    expect(res.status).toBe(403);
    expect(res.headers.get('WWW-Authenticate')).toContain('error="insufficient_scope"');
    expect(res.headers.get('WWW-Authenticate')).toContain(ACME_SEARCH);
  });

  it('refuses an acme:read-only token at the documents gate', async () => {
    const { key, mcp } = await makeAcmeMcp();
    const token = await signAcmeToken(key, { scope: ACME_READ });
    const error = await mcp
      .verify(acmeRequest(token), { requiredScopes: [ACME_DOCUMENTS_READ] })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(McpAuthError);
    expect(error).toMatchObject({ status: 403, code: 'insufficient_scope' });
    const res = mcp.challenge(error);
    expect(res.status).toBe(403);
    expect(res.headers.get('WWW-Authenticate')).toContain(ACME_DOCUMENTS_READ);
  });

  it('refuses a token without acme:read at the ingress gate', async () => {
    const { key, mcp } = await makeAcmeMcp();
    const token = await signAcmeToken(key, { scope: `${ACME_SEARCH} ${ACME_DOCUMENTS_READ}` });
    const error = await mcp
      .verify(acmeRequest(token), { requiredScopes: [ACME_READ] })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(McpAuthError);
    expect(error).toMatchObject({ status: 403, code: 'insufficient_scope' });
    expect(mcp.challenge(error).status).toBe(403);
  });

  it('grants no implicit hierarchy between acme:read and acme:documents:read', async () => {
    const { key, mcp } = await makeAcmeMcp();
    const documentsToken = await signAcmeToken(key, { scope: ACME_DOCUMENTS_READ });
    const readError = await mcp
      .verify(acmeRequest(documentsToken), { requiredScopes: [ACME_READ] })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(readError).toBeInstanceOf(McpAuthError);
    expect(readError).toMatchObject({ status: 403, code: 'insufficient_scope' });
    const readToken = await signAcmeToken(key, { scope: ACME_READ });
    const documentsError = await mcp
      .verify(acmeRequest(readToken), { requiredScopes: [ACME_DOCUMENTS_READ] })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(documentsError).toBeInstanceOf(McpAuthError);
    expect(documentsError).toMatchObject({ status: 403, code: 'insufficient_scope' });
  });

  it('fails a partially satisfied multi-scope requirement and echoes only the missing scope', async () => {
    const { key, mcp } = await makeAcmeMcp();
    const token = await signAcmeToken(key, { scope: ACME_READ });
    const error = await mcp
      .verify(acmeRequest(token), { requiredScopes: [ACME_READ, ACME_SEARCH] })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(McpAuthError);
    expect(error).toMatchObject({ status: 403, code: 'insufficient_scope' });
    const www = mcp.challenge(error).headers.get('WWW-Authenticate')!;
    expect(www).toContain(`scope="${ACME_SEARCH}"`);
    expect(www).not.toContain(ACME_READ);
  });

  it('does not let a generic mcp:* scope satisfy an Acme requirement', async () => {
    const { key, mcp } = await makeAcmeMcp();
    const token = await signAcmeToken(key, { scope: 'mcp:tools:invoke' });
    const error = await mcp
      .verify(acmeRequest(token), { requiredScopes: [ACME_SEARCH] })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(McpAuthError);
    expect(error).toMatchObject({ status: 403, code: 'insufficient_scope' });
    expect(mcp.challenge(error).status).toBe(403);
  });

  it('rejects a wrong audience with 401', async () => {
    const { key, mcp } = await makeAcmeMcp();
    const token = await signAcmeToken(key, {
      audience: 'https://evil.example.test/mcp',
      scope: ACME_SEARCH,
    });
    const error = await mcp.verify(acmeRequest(token)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(McpAuthError);
    expect(error).toMatchObject({ status: 401, code: 'invalid_token' });
    expect(mcp.challenge(error).status).toBe(401);
  });

  it('rejects a wrong issuer with 401', async () => {
    const { key, mcp } = await makeAcmeMcp();
    const token = await signAcmeToken(key, {
      issuer: 'https://evil.example.test',
      scope: ACME_SEARCH,
    });
    const error = await mcp.verify(acmeRequest(token)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(McpAuthError);
    expect(error).toMatchObject({ status: 401, code: 'invalid_token' });
    expect(mcp.challenge(error).status).toBe(401);
  });

  it('rejects an expired token with 401', async () => {
    const { key, mcp } = await makeAcmeMcp();
    const token = await signAcmeToken(key, { expiresInSec: -60, scope: ACME_SEARCH });
    const error = await mcp.verify(acmeRequest(token)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(McpAuthError);
    expect(error).toMatchObject({ status: 401, code: 'invalid_token' });
    expect(mcp.challenge(error).status).toBe(401);
  });

  it('gives tool-argument scopes no authority', async () => {
    const { key, mcp } = await makeAcmeMcp();
    const token = await signAcmeToken(key, { scope: 'mcp:discover' });
    const req = acmeRequest(token, {
      body: JSON.stringify({ scope: ACME_SEARCH, tool: 'search_lots' }),
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
    });
    const error = await mcp.verify(req, { requiredScopes: [ACME_SEARCH] }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(McpAuthError);
    expect(error).toMatchObject({ status: 403, code: 'insufficient_scope' });
    expect(mcp.challenge(error).status).toBe(403);
  });
});

describe('3-qualification — vocabulary neutrality and generic regression', () => {
  it('does not treat Acme scopes as generic MCP scopes', () => {
    expect(isMcpScope(ACME_READ)).toBe(false);
    expect(isMcpScope(ACME_SEARCH)).toBe(false);
    expect(isMcpScope(ACME_DOCUMENTS_READ)).toBe(false);
    expect(isMcpScope('mcp:tools:invoke')).toBe(true);
  });

  it('still accepts generic mcp:tools:invoke grants for generic consumers', async () => {
    const { key, mcp } = await makeAcmeMcp();
    const token = await signAcmeToken(key, { scope: 'mcp:tools:invoke mcp:discover' });
    const ctx = await mcp.verify(acmeRequest(token), { requiredScopes: ['mcp:tools:invoke'] });
    expect(ctx.scopes).toContain('mcp:tools:invoke');
  });

  it('verifies public keys through the injected JWKS port only', async () => {
    const key = await createSigningKey();
    const foreign = await createSigningKey('foreign-1');
    const mcp = createMcpAuth({
      authorizationServers: [AS],
      keySource: keySourceFor([key]),
      resource: RESOURCE,
    });
    const token = await signAcmeToken(foreign, { scope: ACME_READ });
    const error = await mcp
      .verify(acmeRequest(token), { requiredScopes: [ACME_READ] })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(McpAuthError);
    expect(error).toMatchObject({ status: 401, code: 'invalid_token' });
    expect(mcp.challenge(error).status).toBe(401);
  });

  it('rejects a foreign key reusing a known kid (signature check, not kid lookup)', async () => {
    const key = await createSigningKey('acme-qual-1');
    const impostor = await createSigningKey('acme-qual-1');
    const mcp = createMcpAuth({
      authorizationServers: [AS],
      keySource: keySourceFor([impostor]),
      resource: RESOURCE,
    });
    const token = await signAcmeToken(key, { scope: ACME_READ });
    const error = await mcp
      .verify(acmeRequest(token), { requiredScopes: [ACME_READ] })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(McpAuthError);
    expect(error).toMatchObject({ status: 401, code: 'invalid_token' });
    expect(mcp.challenge(error).status).toBe(401);
  });
});

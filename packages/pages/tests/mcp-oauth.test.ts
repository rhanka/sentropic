import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { assetMime, reservedFirstSegments } from '../core/src/ports/profile.ts';
import { createPagesArtifactRoutes, pagesMcpPath, type PagesArtifactHost } from '../server/v1/artifact-routes.ts';
import { createPagesMcpAuth, pagesMcpScopes } from '../server/v1/mcp-auth.ts';
import type { PublicPages } from '../server/v1/public-pages.ts';

const SITE = 'https://pages-mcp.test.local';
const RESOURCE = SITE + pagesMcpPath;
const CANONICAL_PRM = SITE + '/.well-known/oauth-protected-resource' + pagesMcpPath;
const KEY_ID = 'pages-mcp-test-key';
const READ = 'pages:artifacts:read';
const WRITE = 'pages:artifacts:write';

// Production Pages profile: the same capability set the real server compiles
// in server/v1/artifacts.ts (16 base capabilities) plus the two added in
// server/v1/artifact-application.ts (delete, create_upload_page) = 18 tools.
// The operations list mirrors production so profile validation matches; only
// the publish size limits keep their RADAR defaults (irrelevant here).
const profile = compileArtifactsProfile({
  ...RADAR_ARTIFACTS_PROFILE, profileRevisionId: 'pages-artifacts.v2', resultEnvelopeVersion: 2,
  requireExpectedCurrentReleaseId: true,
  rules: {
    ...RADAR_ARTIFACTS_PROFILE.rules, allowPublicSharing: false, reservedFirstSegments,
    mimeTypes: ['html', 'css', 'js', 'json', 'svg', 'ico', 'png', 'woff2', 'webm', 'mp4'].map((ext) => assetMime(`asset.${ext}`)),
  },
  selectedCapabilities: [
    'artifacts_ensure', 'artifacts_publish', 'artifacts_list', 'artifacts_get', 'artifacts_get_source',
    'artifacts_list_versions', 'artifacts_revert', 'artifacts_lookup_people', 'artifacts_list_access',
    'artifacts_set_access', 'artifacts_create_upload', 'artifacts_commit_upload', 'artifacts_list_assets',
    'artifacts_publish_bundle', 'artifacts_publish_bundle_v2', 'artifacts_revoke_reader_consent',
    'artifacts_delete', 'artifacts_create_upload_page',
  ] as const,
  operations: [
    ...RADAR_ARTIFACTS_PROFILE.operations.filter(({ operation }) => !['create_upload_page', 'delete',
      'create_upload', 'commit_upload', 'publish_bundle', 'publish_bundle_v2',
      'revoke_reader_consent', 'list_assets'].includes(operation)),
    { operation: 'create_upload', limits: { idempotencyKeyMaxUnits: 256 }, defaults: {} },
    { operation: 'commit_upload', limits: { idempotencyKeyMaxUnits: 256 }, defaults: { profile: {} } },
    { operation: 'publish_bundle', limits: { idempotencyKeyMaxUnits: 256 }, defaults: { profile: {} } },
    { operation: 'publish_bundle_v2', limits: { idempotencyKeyMaxUnits: 256 }, defaults: { profile: {} } },
    { operation: 'revoke_reader_consent', limits: { idempotencyKeyMaxUnits: 256 }, defaults: {} },
    { operation: 'list_assets', limits: { listAssetsLimitMin: 1, listAssetsLimitMax: 100 }, defaults: { limit: 20 } },
    { operation: 'create_upload_page', limits: {}, defaults: {} },
    { operation: 'delete', limits: { idempotencyKeyMaxUnits: 256 }, defaults: {} },
  ],
});

// The read/write split the MCP route enforces via scopeFor(): 8 read-only (incl. the Pages-local comments tool),
// tools, 18 write tools (7 of them Pages-local: 4 for comments, see the review §3 table, 2 for invitations, and
// 1 for the visibility, listed only with public pages).
const READ_TOOLS = [
  'artifacts_list', 'artifacts_get', 'artifacts_get_source', 'artifacts_list_versions',
  'artifacts_lookup_people', 'artifacts_list_access', 'artifacts_list_assets', 'artifacts_comments_list',
];
const WRITE_TOOLS = [
  'artifacts_ensure', 'artifacts_publish', 'artifacts_create_upload', 'artifacts_commit_upload',
  'artifacts_set_access', 'artifacts_delete', 'artifacts_revert', 'artifacts_publish_bundle',
  'artifacts_revoke_reader_consent', 'artifacts_create_upload_page', 'artifacts_publish_bundle_v2',
  'artifacts_comments_reply', 'artifacts_comments_close', 'artifacts_comments_reopen', 'artifacts_comments_follow', 'artifacts_comments_create',
  'artifacts_invite', 'artifacts_cancel_invitation', 'artifacts_set_visibility',
];

type FakeIdp = {
  issuer: string;
  tokenUrl: string;
  publicKey: Awaited<ReturnType<typeof generateKeyPair>>['publicKey'];
  privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  accessToken(sub: string, scope: string, options?: {
    aud?: string; expired?: boolean; noExp?: boolean; noSub?: boolean;
  }): Promise<string>;
  issueRefresh(sub: string, scope: string): string;
};

async function startFakeMcpIdp(t: TestContext): Promise<FakeIdp> {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const publicJwk = { ...await exportJWK(publicKey), alg: 'EdDSA', kid: KEY_ID, use: 'sig' };
  const refreshTokens = new Map<string, { sub: string; scope: string }>();
  let issuer = '';
  const accessToken = async (sub: string, scope: string, options: {
    aud?: string; expired?: boolean; noExp?: boolean; noSub?: boolean;
  } = {}) => {
    const payload: JWTPayload = { scope, client_id: 'pages-mcp' };
    const signer = new SignJWT(payload)
      .setProtectedHeader({ alg: 'EdDSA', kid: KEY_ID })
      .setIssuer(issuer).setAudience(options.aud ?? RESOURCE).setIssuedAt();
    if (!options.noSub) signer.setSubject(sub);
    if (options.noExp) { /* omit exp: must be refused with 401 */ }
    else if (options.expired) signer.setExpirationTime(new Date(Date.now() - 5_000));
    else signer.setExpirationTime('5m');
    return signer.sign(privateKey);
  };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', issuer);
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    };
    if (url.pathname === '/.well-known/jwks.json' && req.method === 'GET') return json({ keys: [publicJwk] });
    if (url.pathname === '/.well-known/oauth-authorization-server' && req.method === 'GET') {
      return json({ issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
        jwks_uri: issuer + '/.well-known/jwks.json', scopes_supported: [...pagesMcpScopes],
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'] });
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      if (form.get('grant_type') !== 'refresh_token') return json({ error: 'unsupported_grant_type' }, 400);
      const grant = refreshTokens.get(form.get('refresh_token') ?? '');
      if (!grant) return json({ error: 'invalid_grant' }, 400);
      refreshTokens.delete(form.get('refresh_token')!);
      const rotated = randomUUID();
      refreshTokens.set(rotated, grant);
      return json({ access_token: await accessToken(grant.sub, grant.scope),
        refresh_token: rotated, token_type: 'Bearer', expires_in: 300 });
    }
    return json({ error: 'not_found' }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  issuer = `http://127.0.0.1:${address.port}`;
  return { issuer, tokenUrl: issuer + '/token', publicKey, privateKey,
    accessToken,
    issueRefresh: (sub: string, scope: string) => {
      const refresh = randomUUID();
      refreshTokens.set(refresh, { sub, scope });
      return refresh;
    } };
}

function stubHost(calls: unknown[], artifactId = randomUUID()): PagesArtifactHost {
  return {
    profile, storageScopeId: 'pages-preprod', actor: async () => { throw new Error('stub actor is never used'); },
    async invoke(tool, args, principal) {
      calls.push({ tool, args, principal: principal.sub });
      return { ok: true, replayed: false, invocationId: randomUUID(), commitState: 'not_committed',
        result: { status: 200, body: { artifactId } } };
    },
    upload: {
      signer: { sign: () => '', verify: () => '' } as never,
      s3Origins: [], sessions: {} as never,
      pages: {
        get: async () => undefined, create: async () => {}, markExpired: async () => {}, markExchanged: async () => {},
        listExpiredPages: async () => [], countActiveByOwner: async () => 0,
      },
      service: {
        mint: async () => { throw new Error('unexpected mint'); },
        exchange: async () => { throw new Error('unexpected exchange'); },
        listStaged: async () => [], commitFile: async () => { throw new Error('unexpected commit'); },
        createFile: async () => { throw new Error('unexpected create'); },
      },
    },
    confirmation: {
      read: async () => undefined, approve: async () => false, install: async () => {},
      port: { async request() { throw new Error('unexpected request'); }, async consume() { return 'invalid'; } },
    },
  };
}

// Stateful in-memory host for the production-flow test below. It goes through
// the real MCP route (scope filter, readOnly, upload gates) and mimics the
// real dispatch outcomes the review asks for: publish, new version (CAS),
// list_versions, revert, set_access, and delete with a confirmation_required
// round-trip carrying a managementUrl shaped like production
// (site + /api/v1/artifacts/control/delete-confirmations/<uuid>).
// The real DB dispatch (approval, CAS, commit authorization) is covered by
// the DB-gated suites (artifacts-host, sharing-reader, v0-import).
type FlowEntry = { releases: string[]; current: string | null; access: Map<string, string>; deleted: boolean };

function createFlowHost(calls: unknown[]): PagesArtifactHost & { store: Map<string, FlowEntry> } {
  const store = new Map<string, FlowEntry>();
  const pending = new Map<string, { artifactId: string; expectedCurrentReleaseId: string | null; idempotencyKey: string }>();
  const ok = (body: unknown) => ({ ok: true as const, replayed: false, invocationId: randomUUID(),
    commitState: 'not_committed' as const, result: { status: 200, body } });
  const confirmationFailure = (confirmationRef: string, managementUrl: string) => {
    const invocationId = randomUUID();
    return { ok: false as const, replayed: false, invocationId, commitState: 'not_committed' as const,
      failure: { kind: 'operational', category: 'unauthorized_at_commit', httpStatus: 409,
        publicCode: 'confirmation_required', retriable: false,
        details: { confirmationRef, managementUrl, expiresAt: new Date(Date.now() + 600_000).toISOString() },
        invocationId, commitState: 'not_committed' as const, operation: 'delete', phase: 'commit' } };
  };
  const invalidFailure = () => {
    const invocationId = randomUUID();
    return { ok: false as const, replayed: false, invocationId, commitState: 'not_committed' as const,
      failure: { kind: 'operational', category: 'unauthorized_at_commit', httpStatus: 403,
        publicCode: 'confirmation_invalid', retriable: false,
        invocationId, commitState: 'not_committed' as const, operation: 'delete', phase: 'commit' } };
  };
  return {
    store,
    profile, storageScopeId: 'pages-preprod', actor: async () => { throw new Error('stub actor is never used'); },
    async invoke(tool, args, principal) {
      calls.push({ tool, args, principal: principal.sub });
      const body = (args ?? {}) as Record<string, unknown>;
      const artifactId = body.artifactId as string;
      if (tool === 'artifacts_lookup_people') {
        return ok({ people: [{ userRef: 'user-ref-reader-1', displayName: 'Reader', emailHint: 'r***@example.test' }] });
      }
      if (tool === 'artifacts_set_access') {
        const entry = store.get(artifactId);
        if (!entry || entry.deleted) return ok({ artifactId, terminal: false });
        entry.access.set(String(body.principalId), String(body.action));
        return ok({ artifactId, principalId: body.principalId, action: body.action });
      }
      if (tool === 'artifacts_publish_bundle_v2') {
        const expected = (body.expectedCurrentReleaseId ?? null) as string | null;
        let entry = store.get(artifactId);
        if (!entry) {
          if (expected !== null) throw new Error('unexpected CAS for new artifact in test');
          const releaseId = randomUUID();
          store.set(artifactId, { releases: [releaseId], current: releaseId, access: new Map(), deleted: false });
          return ok({ artifactId, releaseId });
        }
        if (entry.deleted || entry.current !== expected) throw new Error('unexpected CAS mismatch in test');
        const releaseId = randomUUID();
        entry.releases.unshift(releaseId);
        entry.current = releaseId;
        return ok({ artifactId, releaseId });
      }
      if (tool === 'artifacts_list_versions') {
        const entry = store.get(artifactId);
        const versions = (entry?.releases ?? []).map((releaseId) => ({ releaseId, isCurrent: releaseId === entry?.current }));
        return ok({ artifactId, currentReleaseId: entry?.current ?? null, versions });
      }
      if (tool === 'artifacts_revert') {
        const entry = store.get(artifactId);
        const target = (body.targetReleaseId ?? body.releaseId) as string;
        if (!entry || entry.deleted || entry.current !== (body.expectedCurrentReleaseId ?? null) ||
            !entry.releases.includes(target)) throw new Error('unexpected revert state in test');
        const releaseId = randomUUID();
        entry.releases.unshift(releaseId);
        entry.current = releaseId;
        return ok({ artifactId, releaseId });
      }
      if (tool === 'artifacts_delete') {
        const entry = store.get(artifactId);
        const expected = (body.expectedCurrentReleaseId ?? null) as string | null;
        if (!entry || entry.deleted || entry.current !== expected) throw new Error('unexpected delete state in test');
        const key = body.idempotencyKey as string;
        const fresh = () => {
          const confirmationRef = randomUUID();
          pending.set(confirmationRef, { artifactId, expectedCurrentReleaseId: expected, idempotencyKey: key });
          return confirmationFailure(confirmationRef,
            SITE + '/api/v1/artifacts/control/delete-confirmations/' + confirmationRef) as never;
        };
        const ref = body.confirmationRef as string | undefined;
        if (typeof ref !== 'string' || !ref) {
          const known = [...pending.entries()].find(([, c]) => c.artifactId === artifactId &&
            c.idempotencyKey === key && c.expectedCurrentReleaseId === expected);
          return known ? confirmationFailure(known[0],
            SITE + '/api/v1/artifacts/control/delete-confirmations/' + known[0]) as never : fresh();
        }
        const challenge = pending.get(ref);
        if (!challenge || challenge.artifactId !== artifactId || challenge.idempotencyKey !== key ||
            challenge.expectedCurrentReleaseId !== expected) return invalidFailure() as never;
        pending.delete(ref);
        entry.deleted = true;
        return ok({ artifactId, terminal: true });
      }
      return ok({ artifactId });
    },
    upload: {
      signer: { sign: () => '', verify: () => '' } as never,
      s3Origins: [], sessions: {} as never,
      pages: {
        get: async () => undefined, create: async () => {}, markExpired: async () => {}, markExchanged: async () => {},
        listExpiredPages: async () => [], countActiveByOwner: async () => 0,
      },
      service: {
        mint: async () => { throw new Error('unexpected mint'); },
        exchange: async () => { throw new Error('unexpected exchange'); },
        listStaged: async () => [], commitFile: async () => { throw new Error('unexpected commit'); },
        createFile: async () => { throw new Error('unexpected create'); },
      },
    },
    confirmation: {
      read: async () => undefined, approve: async () => false, install: async () => {},
      port: { async request() { throw new Error('unexpected request'); }, async consume() { return 'invalid'; } },
    },
  };
}

async function startRouteServer(t: TestContext, route: ReturnType<typeof createPagesArtifactRoutes>) {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(name, value);
        else if (Array.isArray(value)) headers.set(name, value.join(', '));
      }
      const request = body.length && req.method !== 'GET' && req.method !== 'HEAD'
        ? new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, body })
        : new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers });
      const response = await route(request, async (take) => take(JSON.parse(body.toString('utf8')), () => {}));
      if (!response) {
        res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 'not_found' }));
        return;
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 'internal_error' }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

test('protected-resource metadata answers on the canonical, root and legacy paths', async (t) => {
  const idp = await startFakeMcpIdp(t);
  // The metadata assertions below do not depend on the IdP keys; the injected
  // source only lets the same instance verify tokens in the tests that follow.
  const { publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const { mcp } = createPagesMcpAuth({ siteOrigin: SITE, oidcIssuer: idp.issuer, env: {},
    keySource: { resolveKey: async () => publicKey } });
  const metadata = mcp.metadata();
  assert.equal(metadata.resource, RESOURCE);
  assert.deepEqual(metadata.authorization_servers, [idp.issuer]);
  assert.deepEqual(new Set(metadata.scopes_supported), new Set([READ, WRITE, 'offline_access']));
  assert.ok(!(pagesMcpScopes as readonly string[]).includes('offline_access'), 'no tool asks for the renewal right');
  assert.deepEqual(metadata.bearer_methods_supported, ['header']);

  const canonical = await mcp.handle(new Request(CANONICAL_PRM));
  assert.equal(canonical?.status, 200);
  assert.deepEqual((await canonical?.json()).resource, RESOURCE);

  // The core serves only the canonical path and the pre-RFC appended suffix:
  // the bare root well-known is served by the site router from the same
  // metadata document.
  assert.equal(await mcp.handle(new Request(SITE + '/.well-known/oauth-protected-resource')), null);
  assert.equal(await mcp.handle(new Request(SITE + '/api/other')), null);
  const legacy = await mcp.handle(new Request(RESOURCE + '/.well-known/oauth-protected-resource'));
  assert.equal(legacy?.status, 308);
  assert.equal(legacy?.headers.get('location'), CANONICAL_PRM);

  // Discovery chain: the PRM points at an authorization server whose metadata
  // describes the token endpoint, the JWKS and the Pages scopes.
  const authorizationServer = metadata.authorization_servers[0];
  const discovery = await (await fetch(authorizationServer + '/.well-known/oauth-authorization-server')).json();
  assert.equal(discovery.issuer, idp.issuer);
  assert.equal(discovery.token_endpoint, idp.tokenUrl);
  assert.equal(discovery.jwks_uri, idp.issuer + '/.well-known/jwks.json');
  assert.ok(discovery.scopes_supported.includes(READ));
  assert.ok(discovery.scopes_supported.includes(WRITE));
  const jwks = await (await fetch(discovery.jwks_uri)).json();
  assert.equal(jwks.keys.length, 1);
});

test('unauthenticated MCP calls are challenged with the resource metadata URL', async (t) => {
  const idp = await startFakeMcpIdp(t);
  const { publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const { mcp } = createPagesMcpAuth({ siteOrigin: SITE, oidcIssuer: idp.issuer, env: {},
    keySource: { resolveKey: async () => publicKey } });
  const route = createPagesArtifactRoutes(stubHost([]), false, false, mcp);
  const response = await route(new Request(RESOURCE, { method: 'POST',
    headers: { 'Content-Type': 'application/json' } }),
  async (take) => take({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, () => {}));
  assert.equal(response?.status, 401);
  const challenge = response?.headers.get('www-authenticate') ?? '';
  assert.match(challenge, /^Bearer /);
  assert.ok(challenge.includes('error="invalid_token"'));
  assert.ok(challenge.includes(`resource_metadata="${CANONICAL_PRM}"`));
});

async function connectClient(origin: string, token: string) {
  const transport = new StreamableHTTPClientTransport(new URL(origin + pagesMcpPath), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'pages-mcp-oauth-test', version: '0.0.0' });
  await client.connect(transport);
  return { client, transport };
}

test('an SDK client lists the tools and publishes a page, then refreshes after expiry', async (t) => {
  const idp = await startFakeMcpIdp(t);
  const { mcp } = createPagesMcpAuth({ siteOrigin: SITE, oidcIssuer: idp.issuer, env: {},
    keySource: { resolveKey: async () => idp.publicKey } });
  const calls: unknown[] = [];
  const artifactId = randomUUID();
  const route = createPagesArtifactRoutes(stubHost(calls, artifactId), false, false, mcp);
  const origin = await startRouteServer(t, route);
  const scope = `${READ} ${WRITE}`;

  const token = await idp.accessToken('owner', scope);
  const { client } = await connectClient(origin, token);
  const listed = await client.listTools();
  const names = listed.tools.map((tool) => tool.name);
  assert.ok(names.includes('artifacts_list_versions'));
  assert.ok(names.includes('artifacts_publish_bundle_v2'));

  const published = await client.callTool({ name: 'artifacts_publish_bundle_v2', arguments: {
    artifactId, idempotencyKey: randomUUID(), expectedCurrentReleaseId: null,
    files: [{ path: 'index.html', mimeType: 'text/html', text: '<h1>OAuth page</h1>' }],
  } });
  assert.equal((published as { isError?: boolean }).isError ?? false, false);
  const structured = (published as { structuredContent?: unknown }).structuredContent;
  assert.ok(structured && typeof structured === 'object');
  assert.ok(JSON.stringify(structured).includes(artifactId));
  assert.ok(calls.some((call) => (call as { tool?: string }).tool === 'artifacts_publish_bundle_v2'));
  assert.equal(SITE + '/p/' + artifactId, RESOURCE.replace(pagesMcpPath, '/p/' + artifactId));

  const foreign = await idp.accessToken('owner', scope, { aud: 'https://other.example/mcp' });
  const foreignResponse = await fetch(origin + pagesMcpPath, { method: 'POST',
    headers: { Authorization: `Bearer ${foreign}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }) });
  assert.equal(foreignResponse.status, 401);
  assert.ok((foreignResponse.headers.get('www-authenticate') ?? '').includes('error="invalid_token"'));

  const readOnly = await idp.accessToken('owner', READ);
  const denied = await fetch(origin + pagesMcpPath, { method: 'POST',
    headers: { Authorization: `Bearer ${readOnly}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call',
      params: { name: 'artifacts_publish_bundle_v2', arguments: { artifactId } } }) });
  assert.equal(denied.status, 403);
  assert.ok((denied.headers.get('www-authenticate') ?? '').includes('insufficient_scope'));

  const refresh = idp.issueRefresh('owner', scope);
  const expired = await idp.accessToken('owner', scope, { expired: true });
  const stale = await fetch(origin + pagesMcpPath, { method: 'POST',
    headers: { Authorization: `Bearer ${expired}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} }) });
  assert.equal(stale.status, 401);

  const refreshed = await (await fetch(idp.tokenUrl, { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh }) })).json() as {
    access_token?: unknown; refresh_token?: unknown };
  assert.equal(typeof refreshed.access_token, 'string');
  assert.equal(typeof refreshed.refresh_token, 'string');
  assert.notEqual(refreshed.refresh_token, refresh);
  const replayed = await fetch(idp.tokenUrl, { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh }) });
  assert.equal(replayed.status, 400);

  const { client: restarted } = await connectClient(origin, refreshed.access_token as string);
  const relisted = await restarted.listTools();
  assert.ok(relisted.tools.some((tool) => tool.name === 'artifacts_publish_bundle_v2'));
});

test('tokens with no exp, no sub or another alg are refused with a 401 challenge', async (t) => {
  const idp = await startFakeMcpIdp(t);
  const { mcp } = createPagesMcpAuth({ siteOrigin: SITE, oidcIssuer: idp.issuer, env: {},
    keySource: { resolveKey: async () => idp.publicKey } });
  const route = createPagesArtifactRoutes(stubHost([]), false, false, mcp);
  const post = (token: string) => route(new Request(RESOURCE, { method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }),
  async (take) => take({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, () => {}));
  const expectChallenge = (response: Response | undefined) => {
    assert.equal(response?.status, 401);
    const challenge = response?.headers.get('www-authenticate') ?? '';
    assert.ok(challenge.includes('error="invalid_token"'), challenge);
    assert.ok(challenge.includes(`resource_metadata="${CANONICAL_PRM}"`), challenge);
  };

  expectChallenge(await post(await idp.accessToken('owner', READ, { noExp: true })));
  expectChallenge(await post(await idp.accessToken('owner', READ, { noSub: true })));
  expectChallenge(await post(await idp.accessToken('', READ)));

  // Another algorithm: HS256 signed with a known secret. The kit key source
  // below can verify HS256, so only the Pages EdDSA pin refuses it.
  const hsSecret = new Uint8Array(32);
  crypto.getRandomValues(hsSecret);
  const { mcp: hsMcp } = createPagesMcpAuth({ siteOrigin: SITE, oidcIssuer: idp.issuer, env: {},
    keySource: { resolveKey: async (header) => header.alg === 'HS256' ? hsSecret : idp.publicKey } });
  const hsRoute = createPagesArtifactRoutes(stubHost([]), false, false, hsMcp);
  const hsToken = await new SignJWT({ scope: READ, client_id: 'pages-mcp' })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer(idp.issuer).setSubject('owner')
    .setAudience(RESOURCE).setIssuedAt().setExpirationTime('5m').sign(hsSecret);
  const hsResponse = await hsRoute(new Request(RESOURCE, { method: 'POST',
    headers: { Authorization: `Bearer ${hsToken}`, 'Content-Type': 'application/json' } }),
  async (take) => take({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, () => {}));
  expectChallenge(hsResponse);
});

test('production tools/list composition and the publish/version/revert/access/delete flow', async (t) => {
  const idp = await startFakeMcpIdp(t);
  const { mcp } = createPagesMcpAuth({ siteOrigin: SITE, oidcIssuer: idp.issuer, env: {},
    keySource: { resolveKey: async () => idp.publicKey } });
  const calls: unknown[] = [];
  const host = createFlowHost(calls);
  const visibility = 'artifacts_set_visibility';
  const closed = await startRouteServer(t, createPagesArtifactRoutes(host, false, false, mcp));
  const route = createPagesArtifactRoutes(host, false, false, mcp, null, null, { openAmong: async () => new Map() } as unknown as PublicPages);
  const origin = await startRouteServer(t, route);
  const list = async (token: string, from = origin) => {
    const response = await fetch(from + pagesMcpPath, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    assert.equal(response.status, 200);
    return (await response.json()).result.tools.map((tool: { name: string }) => tool.name).sort();
  };
  const call = async (token: string, name: string, args: unknown, id = 2) => {
    const response = await fetch(origin + pagesMcpPath, { method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) });
    assert.equal(response.status, 200);
    return (await response.json()).result as { isError: boolean; structuredContent: {
      ok?: boolean; output?: Record<string, unknown>; error?: { code?: string; details?: Record<string, unknown> } } };
  };

  // tools/list composition: read token sees the 8 read tools, write token
  // sees the 17 write tools visible without browser upload, both see 25.
  const readToken = await idp.accessToken('owner', READ);
  const writeToken = await idp.accessToken('owner', WRITE);
  const bothToken = await idp.accessToken('owner', `${READ} ${WRITE}`);
  assert.deepEqual(await list(readToken), [...READ_TOOLS].sort());
  assert.deepEqual(await list(writeToken),
    [...WRITE_TOOLS].filter((name) => name !== 'artifacts_create_upload_page').sort());
  const both = await list(bothToken);
  assert.equal(both.length, 25);
  const without = await list(bothToken, closed);
  assert.equal(without.length, 24);
  assert.deepEqual(without, both.filter((name: string) => name !== visibility), 'without the option, the tool is not listed');
  assert.ok(!both.includes('artifacts_create_upload_page'));
  assert.ok(both.includes('artifacts_delete'));
  const fullTools = await (await fetch(origin + pagesMcpPath, { method: 'POST',
    headers: { Authorization: `Bearer ${bothToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }) })).json();
  for (const name of ['artifacts_publish', 'artifacts_delete', 'artifacts_revert']) {
    assert.ok(fullTools.result.tools.find((tool: { name: string }) => tool.name === name)
      .inputSchema.required.includes('expectedCurrentReleaseId'), name);
  }
  assert.match(fullTools.result.tools.find((tool: { name: string }) => tool.name === 'artifacts_delete').description, /never you/);

  const artifactId = randomUUID();
  const files = [{ path: 'index.html', mimeType: 'text/html', text: '<h1>Flow page</h1>' }];

  const first = await call(bothToken, 'artifacts_publish_bundle_v2', {
    artifactId, idempotencyKey: randomUUID(), expectedCurrentReleaseId: null, files,
  });
  assert.equal(first.isError, false, JSON.stringify(first));
  const releaseA = first.structuredContent.output?.releaseId as string;
  assert.match(releaseA, /^[0-9a-f-]{36}$/);

  const second = await call(bothToken, 'artifacts_publish_bundle_v2', {
    artifactId, idempotencyKey: randomUUID(), expectedCurrentReleaseId: releaseA,
    files: [{ path: 'index.html', mimeType: 'text/html', text: '<h1>Flow page v2</h1>' }],
  });
  assert.equal(second.isError, false, JSON.stringify(second));
  const releaseB = second.structuredContent.output?.releaseId as string;
  assert.notEqual(releaseB, releaseA);

  const versions = await call(bothToken, 'artifacts_list_versions', { artifactId });
  assert.equal(versions.isError, false, JSON.stringify(versions));
  assert.deepEqual((versions.structuredContent.output?.versions as Array<{ releaseId: string }>)
    .map(({ releaseId }) => releaseId), [releaseB, releaseA]);

  const reverted = await call(bothToken, 'artifacts_revert', {
    artifactId, targetReleaseId: releaseA, expectedCurrentReleaseId: releaseB, idempotencyKey: randomUUID(),
  });
  assert.equal(reverted.isError, false, JSON.stringify(reverted));
  const releaseC = reverted.structuredContent.output?.releaseId as string;
  assert.notEqual(releaseC, releaseB);

  const lookedUp = await call(bothToken, 'artifacts_lookup_people', { query: 'Reader', limit: 1 });
  assert.equal(lookedUp.isError, false, JSON.stringify(lookedUp));
  const granted = await call(bothToken, 'artifacts_set_access', {
    artifactId, principalId: 'user-ref-reader-1', action: 'grant', grant: 'read', idempotencyKey: randomUUID(),
  });
  assert.equal(granted.isError, false, JSON.stringify(granted));

  const deleteKey = randomUUID();
  const challenged = await call(bothToken, 'artifacts_delete', {
    artifactId, expectedCurrentReleaseId: releaseC, idempotencyKey: deleteKey,
  });
  assert.equal(challenged.isError, true);
  assert.equal(challenged.structuredContent.error?.code, 'confirmation_required');
  const details = challenged.structuredContent.error?.details as {
    confirmationRef?: unknown; managementUrl?: unknown; expiresAt?: unknown };
  assert.equal(typeof details.confirmationRef, 'string');
  // Browser approval itself stays out of MCP: the user opens the
  // managementUrl in a browser, then repeats the call with confirmationRef.
  assert.match(String(details.managementUrl),
    new RegExp(`^${SITE.replaceAll('.', '[.]')}/api/v1/artifacts/control/delete-confirmations/[0-9a-f-]{36}$`));
  // Lost answer: the identical call with the same key returns the same challenge.
  const repeated = await call(bothToken, 'artifacts_delete', {
    artifactId, expectedCurrentReleaseId: releaseC, idempotencyKey: deleteKey,
  });
  assert.equal((repeated.structuredContent.error?.details as { confirmationRef?: unknown })?.confirmationRef,
    details.confirmationRef);
  // A different key cannot spend this challenge: the server refuses it, with no new link.
  const wrongKey = await call(bothToken, 'artifacts_delete', {
    artifactId, expectedCurrentReleaseId: releaseC, idempotencyKey: randomUUID(),
    confirmationRef: details.confirmationRef,
  });
  assert.equal(wrongKey.isError, true);
  assert.equal(wrongKey.structuredContent.error?.code, 'confirmation_invalid');
  const deleted = await call(bothToken, 'artifacts_delete', {
    artifactId, expectedCurrentReleaseId: releaseC, idempotencyKey: deleteKey,
    confirmationRef: details.confirmationRef,
  });
  assert.equal(deleted.isError, false, JSON.stringify(deleted));
  assert.equal(deleted.structuredContent.output?.terminal, true);
});

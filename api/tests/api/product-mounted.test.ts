import { createJwksService } from '@sentropic/auth-hono';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../src/app';
import { db } from '../../src/db/client';
import { workspaces } from '../../src/db/schema';
import { buildCanonicalPerAppTools, computeManifestDigest, computeProfileDigest,
  computeToolDefinitionsDigest } from '../../src/services/artifacts/app-registration';
import { createJwksAdapter } from '../../src/services/auth/jwks-adapter';
import { PLATFORM_TENANT_ID } from '../../src/services/workspace-service';
import { cleanupAuthData, createTestUser } from '../utils/auth-helper';
import { ensureSigningKey } from '../utils/oauth-consent-flow';

const origin = 'https://product.example.org';
const issuer = 'https://identity.example.org';
const resource = origin + '/api/v1';

const registration = (appSlug: string, workspaceId: string, tenantId = PLATFORM_TENANT_ID) => {
  const selectedCapabilities = ['artifacts_get'];
  const profileDigest = computeProfileDigest(selectedCapabilities);
  const toolDefinitionsDigest = computeToolDefinitionsDigest(buildCanonicalPerAppTools(selectedCapabilities, {}));
  const mcpResource = resource + '/mcp/apps/' + appSlug;
  return {
    appInstanceId: appSlug + '-prod', appSlug, workspaceId, tenantId, environment: 'prod',
    storage: { storageScopeId: appSlug, origin: 'imported', quotaBytes: 1000, placement: 'db' },
    profile: { selectedCapabilities, profileDigest,
      manifestDigest: computeManifestDigest(profileDigest, toolDefinitionsDigest, mcpResource) },
    presentation: { toolSummaries: {}, toolDefinitionsDigest },
    mcp: { resource: mcpResource, clientIds: ['h2a-cli'] },
    knowledge: { repoId: 'example/apps', commitSha: 'a'.repeat(40), path: appSlug, digest: 'b'.repeat(64) },
    revision: 'r1', reviewedBy: ['owner'],
  };
};

const viewerRequest = async (subject: string) => {
  await ensureSigningKey('product-test-kid');
  const service = createJwksService({
    clock: { now: () => new Date(), addSeconds: (date, seconds) => new Date(date.getTime() + seconds * 1000) },
    jwksPort: createJwksAdapter(),
  });
  return async (audience: string, path: string) => {
    const token = await service.signJwt({ client_id: 'h2a-cli', scope: 'product:read', tid: PLATFORM_TENANT_ID },
      { issuer, audience, expiresAt: new Date(Date.now() + 60_000), jti: crypto.randomUUID(), subject, type: 'JWT' });
    return app.request(resource + path, { headers: { authorization: 'Bearer ' + token } });
  };
};

describe('mounted product routes', () => {
  beforeEach(() => {
    vi.stubEnv('SENTROPIC_CLUSTER_ID', '538dc9f2-c423-4ae6-ab92-0d42e16c1140');
    vi.stubEnv('SENTROPIC_CLUSTER_ORIGIN', origin);
    vi.stubEnv('SENTROPIC_CLUSTER_ISSUER', issuer);
    vi.stubEnv('SENTROPIC_CLUSTER_AUTHORIZED_ORIGINS', [origin, issuer].join(','));
  });
  afterEach(() => vi.unstubAllEnvs());

  it('challenges unauthenticated callers even when cluster metadata is unconfigured', async () => {
    vi.stubEnv('SENTROPIC_CLUSTER_ID', undefined);
    const metadata = origin + '/.well-known/oauth-protected-resource/api/v1';
    const response = await app.request(resource + '/product/doctor');
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(`resource_metadata="${metadata}"`);
    const prm = await app.request(metadata);
    expect(prm.status).toBe(503);
    expect(await prm.json()).toEqual({ error: 'cluster_discovery_unconfigured' });
  });

  it('serves both public documents and challenges callers on the advertised resource', async () => {
    const cluster = await app.request(origin + '/.well-known/sentropic-cluster');
    expect(cluster.status).toBe(200);
    expect(await cluster.json()).toMatchObject({ version: '0.4', issuer, apiBase: resource });
    const metadata = origin + '/.well-known/oauth-protected-resource/api/v1';
    const prm = await app.request(metadata);
    expect(await prm.json()).toMatchObject({ resource, authorization_servers: [issuer] });
    for (const path of ['/product/doctor', '/product/apps']) {
      const response = await app.request(resource + path);
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain(`resource_metadata="${metadata}"`);
    }
  });

  it('reads a real viewer role through CM and refuses the MCP audience', async () => {
    const user = await createTestUser({ withWorkspace: true, withSession: false, role: 'guest' });
    try {
      const request = await viewerRequest(user.id);
      const response = await request(resource, '/product/doctor?workspaceId=' + user.workspaceId);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ identity: { sub: user.id, workspaceRole: 'viewer' },
        server: { modules: expect.arrayContaining([expect.objectContaining({ namespace: '/mcp' })]) } });
      expect((await request(resource, '/product/apps')).status).toBe(200);
      expect((await request(resource + '/mcp', '/product/apps')).status).toBe(403);
    } finally {
      await cleanupAuthData();
    }
  });

  it('isolates refused registrations and excludes foreign and hidden workspaces', async () => {
    const user = await createTestUser({ withWorkspace: true, withSession: false, role: 'guest' });
    try {
      const request = await viewerRequest(user.id);
      const workspaceId = user.workspaceId!;
      vi.stubEnv('CM_REGISTRATION_ENABLED', '1');
      vi.stubEnv('APP_ARTIFACT_REGISTRATIONS_JSON', JSON.stringify([
        {}, registration('member', workspaceId), registration('foreign', workspaceId, 'other-tenant'),
        registration('unrelated', crypto.randomUUID()),
      ]));
      const apps = await request(resource, '/product/apps');
      expect(apps.status).toBe(200);
      expect(await apps.json()).toMatchObject({ items: [{ appInstanceId: 'member-prod', appSlug: 'member' }] });
      await db.update(workspaces).set({ hiddenAt: new Date() }).where(eq(workspaces.id, workspaceId));
      expect(await (await request(resource, '/product/apps')).json()).toMatchObject({ items: [] });
      for (const path of ['/product/apps', '/product/doctor']) {
        expect((await request(resource, path + '?workspaceId=' + workspaceId)).status).toBe(403);
      }
      vi.stubEnv('APP_ARTIFACT_REGISTRATIONS_JSON', '{');
      expect((await request(resource, '/product/apps')).status).toBe(503);
    } finally {
      await cleanupAuthData();
    }
  });
});

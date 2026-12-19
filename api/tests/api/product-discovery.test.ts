import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { protectedResourceMetadataPath } from '@sentropic/mcp-auth';
import {
  CLUSTER_DISCOVERY_PATH,
  PRODUCT_API_SCOPES,
  PRODUCT_PRM_PATH,
  buildClusterDiscoveryDocument,
  createProductDiscoveryRouter,
  resolveClusterDiscoveryConfig,
} from '../../src/routes/namespaces/product-discovery';
const now = new Date('2026-12-18T12:00:00.000Z');
const CLUSTER_ID = '538dc9f2-c423-4ae6-ab92-0d42e16c1140';
const apiOrigin = 'https://stp.example.com';
const config = { clusterId: CLUSTER_ID, clusterOrigin: apiOrigin, issuer: 'https://auth.example.com' };
const multiOrigin = { ...config, authorizedOrigins: [apiOrigin, 'https://auth.example.com'] };
type Discovery = {
  version: string; clusterId: string; clusterOrigin: string; issuer: string; apiBase: string;
  services: Record<string, { transport: string; endpoint: string; resource: string; scopes: string[] }>;
  authorizedOrigins: string[]; revision: number; issuedAt: number; expiresAt: number;
};
const CLOSED_KEYS = ['version', 'clusterId', 'clusterOrigin', 'issuer', 'apiBase', 'services',
  'authorizedOrigins', 'revision', 'issuedAt', 'expiresAt'];
const SERVICE_KEYS = ['transport', 'endpoint', 'resource', 'scopes'];
const SCOPE_TOKEN = /^[!#-\[\]-~]+$/u;
/** The strict v0.4 reader the h2a pair command runs, re-implemented so the fixture cannot drift. */
function parseDiscoveryV04(value: unknown, at: Date): Discovery {
  expect(value).toBeTypeOf('object');
  const doc = value as Discovery;
  expect(Object.keys(doc).sort()).toEqual([...CLOSED_KEYS].sort());
  expect(doc.version).toBe('0.4');
  expect(doc.clusterId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  for (const origin of [doc.clusterOrigin, doc.issuer]) {
    expect(origin).toBe(new URL(origin).origin);
    expect(origin.startsWith('https://')).toBe(true);
  }
  expect(doc.apiBase.startsWith('https://')).toBe(true);
  expect(doc.apiBase.endsWith('/')).toBe(false);
  expect(doc.authorizedOrigins).toContain(doc.clusterOrigin);
  expect(Number.isInteger(doc.revision)).toBe(true);
  expect(doc.revision).toBeGreaterThanOrEqual(1);
  expect(Number.isInteger(doc.issuedAt)).toBe(true);
  expect(Number.isInteger(doc.expiresAt)).toBe(true);
  expect(doc.expiresAt - doc.issuedAt).toBeGreaterThan(0);
  expect(doc.expiresAt - doc.issuedAt).toBeLessThanOrEqual(86_400);
  expect(doc.issuedAt).toBeLessThanOrEqual(Math.floor(at.getTime() / 1_000) + 60);
  expect(doc.services.pages?.transport).toBe('mcp');
  expect(doc.services['session-turn']?.transport).toBe('session-turn');
  for (const [id, service] of Object.entries(doc.services)) {
    expect(id).toMatch(/^[a-z][a-z0-9-]{0,63}$/u);
    expect(Object.keys(service).sort()).toEqual([...SERVICE_KEYS].sort());
    expect(service.endpoint.startsWith('https://')).toBe(true);
    expect(service.endpoint.endsWith('/')).toBe(false);
    expect(service.resource.startsWith('https://')).toBe(true);
    expect(service.resource.endsWith('/')).toBe(false);
    expect(service.scopes.length).toBeGreaterThan(0);
    expect(new Set(service.scopes).size).toBe(service.scopes.length);
    for (const scope of service.scopes) expect(scope).toMatch(SCOPE_TOKEN);
  }
  return doc;
}
describe('GET /.well-known/sentropic-cluster', () => {
  it('emits the exact v0.4 document the h2a pair command accepts', () => {
    const document = parseDiscoveryV04(buildClusterDiscoveryDocument(multiOrigin, now), now);
    expect(document.clusterId).toBe(CLUSTER_ID);
    expect(document.apiBase).toBe(`${apiOrigin}/api/v1`);
    expect(document.services.mcp).toMatchObject({ transport: 'mcp',
      endpoint: `${apiOrigin}/api/v1/mcp`, resource: `${apiOrigin}/api/v1/mcp` });
    expect(document.services.product).toMatchObject({ transport: 'http',
      endpoint: `${apiOrigin}/api/v1`, scopes: PRODUCT_API_SCOPES.slice(0, 6) });
    expect(document.services['session-turn']).toMatchObject({
      endpoint: `${apiOrigin}/api/v1/auth`,
      resource: `${apiOrigin}/api/v1/auth/session/turn/v1` });
    expect(document.issuedAt).toBe(1_797_595_200);
    expect(document.expiresAt - document.issuedAt).toBe(3_600);
  });
  it('refuses to emit a document the parser would reject', () => {
    expect(() => buildClusterDiscoveryDocument({ ...config, clusterId: 'not-a-uuid' }, now))
      .toThrowError('clusterId must be a lowercase UUIDv4');
    expect(() => buildClusterDiscoveryDocument({ ...config, clusterOrigin: 'http://stp.example.com' }, now))
      .toThrowError('clusterOrigin must be https');
    expect(() => buildClusterDiscoveryDocument({ ...config, clusterOrigin: `${apiOrigin}/api/v1` }, now))
      .toThrowError('clusterOrigin must be an origin without a path');
    expect(() => buildClusterDiscoveryDocument({ ...config, ttlSeconds: 86_401 }, now))
      .toThrowError('ttlSeconds must be 1..86400');
    expect(() => buildClusterDiscoveryDocument({ ...config, revision: 0 }, now))
      .toThrowError('revision must be >= 1');
    // A multi-origin deployment must declare its authorized origins: no implicit widening.
    expect(() => buildClusterDiscoveryDocument(config, now)).toThrowError('authorizedOrigins must include');
  });
  it('answers 503 cluster_discovery_unconfigured when the deployment is not a cluster', async () => {
    const router = new Hono().route('/.well-known', createProductDiscoveryRouter({
      resolve: () => null, now: () => now }));
    const response = await router.request(`/.well-known${CLUSTER_DISCOVERY_PATH}`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'cluster_discovery_unconfigured' });
  });
  it('serves the document publicly with a five-minute cache and no tenant data', async () => {
    const router = new Hono().route('/.well-known', createProductDiscoveryRouter({
      resolve: () => ({ ...config, authorizedOrigins: [apiOrigin, 'https://auth.example.com'] }),
      now: () => now }));
    const response = await router.request(`/.well-known${CLUSTER_DISCOVERY_PATH}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    const body = await response.json();
    parseDiscoveryV04(body, now);
    expect(JSON.stringify(body)).not.toMatch(/"(?:sub|tenantId|token|secret)":/u);
  });
  it('resolves its configuration from the deployment environment only', () => {
    expect(resolveClusterDiscoveryConfig({ apiOrigin, issuer: apiOrigin, env: {} })).toBeNull();
    expect(resolveClusterDiscoveryConfig({ apiOrigin, issuer: apiOrigin,
      env: { SENTROPIC_CLUSTER_ID: 'nope' } })).toBeNull();
    expect(resolveClusterDiscoveryConfig({ apiOrigin, issuer: apiOrigin,
      env: { SENTROPIC_CLUSTER_ID: CLUSTER_ID } })).toEqual({
      clusterId: CLUSTER_ID, clusterOrigin: apiOrigin, issuer: apiOrigin, revision: undefined,
      ttlSeconds: undefined, authorizedOrigins: undefined, pagesResource: undefined });
    expect(resolveClusterDiscoveryConfig({ apiOrigin, issuer: 'https://auth.example.com',
      env: { SENTROPIC_CLUSTER_ID: CLUSTER_ID,
        SENTROPIC_CLUSTER_AUTHORIZED_ORIGINS: `${apiOrigin},https://auth.example.com` } }))
      .toMatchObject({ authorizedOrigins: [apiOrigin, 'https://auth.example.com'] });
  });
});
describe('GET /.well-known/oauth-protected-resource/api/v1', () => {
  it('is the RFC 9728 §3.1 path of the product API resource', () => {
    expect(protectedResourceMetadataPath(`${apiOrigin}/api/v1`)).toBe(`/.well-known${PRODUCT_PRM_PATH}`);
  });
  it('advertises Audience #1 and its scopes', async () => {
    const router = new Hono().route('/.well-known', createProductDiscoveryRouter({
      resolve: () => ({ ...config, authorizedOrigins: [apiOrigin, 'https://auth.example.com'] }),
      now: () => now }));
    const response = await router.request(`/.well-known${PRODUCT_PRM_PATH}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await response.json()).toEqual({
      resource: `${apiOrigin}/api/v1`,
      authorization_servers: ['https://auth.example.com'],
      bearer_methods_supported: ['header'],
      dpop_signing_alg_values_supported: ['EdDSA'],
      scopes_supported: [...PRODUCT_API_SCOPES],
    });
  });
});

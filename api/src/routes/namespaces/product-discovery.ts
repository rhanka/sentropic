import { Hono } from 'hono';
import { buildProtectedResourceMetadata } from '@sentropic/mcp-auth';
import { productClusterId } from '../../services/product/cluster-id';
import {
  DISCOVERY_CACHE_CONTROL, PRODUCT_API_SCOPES, buildClusterDiscoveryDocument,
  type ClusterDiscoveryConfig,
} from './product-cluster';

export { PRODUCT_API_SCOPES, buildClusterDiscoveryDocument };
export const CLUSTER_DISCOVERY_PATH = '/sentropic-cluster';
export const PRODUCT_PRM_PATH = '/oauth-protected-resource/api/v1';

export interface ClusterDiscoveryResolveRequest {
  readonly apiOrigin: string;
  readonly issuer: string;
  readonly env: Record<string, string | undefined>;
}

/**
 * Resolve the document config from the deployment environment, or null when the deployment is not
 * a cluster: `h2a cluster pair` must never see a synthetic id or a guessable origin.
 */
export const resolveClusterDiscoveryConfig = (
  request: ClusterDiscoveryResolveRequest,
): ClusterDiscoveryConfig | null => {
  const { env } = request;
  const clusterId = productClusterId(env.SENTROPIC_CLUSTER_ID);
  if (!clusterId) return null;
  const revision = env.SENTROPIC_CLUSTER_REVISION?.trim();
  const ttlSeconds = env.SENTROPIC_CLUSTER_TTL_SECONDS?.trim();
  const authorizedOrigins = env.SENTROPIC_CLUSTER_AUTHORIZED_ORIGINS
    ?.split(',').map((value) => value.trim()).filter((value) => value.length > 0);
  const config: ClusterDiscoveryConfig = {
    clusterId,
    clusterOrigin: env.SENTROPIC_CLUSTER_ORIGIN?.trim() || request.apiOrigin,
    issuer: env.SENTROPIC_CLUSTER_ISSUER?.trim() || request.issuer,
    revision: revision ? Number(revision) : undefined,
    ttlSeconds: ttlSeconds ? Number(ttlSeconds) : undefined,
    authorizedOrigins,
    pagesResource: env.SENTROPIC_CLUSTER_PAGES_RESOURCE?.trim() || undefined,
  };
  return config;
};

export interface ProductDiscoveryRouterOptions {
  readonly resolve: (request: Request) => ClusterDiscoveryConfig | null;
  readonly now?: () => Date;
}

const cacheHeaders = { 'Cache-Control': DISCOVERY_CACHE_CONTROL };

export const createProductDiscoveryRouter = (options: ProductDiscoveryRouterOptions): Hono => {
  const router = new Hono();
  const now = (): Date => options.now?.() ?? new Date();

  router.get(CLUSTER_DISCOVERY_PATH, (c) => {
    try {
      const config = options.resolve(c.req.raw);
      if (!config) return c.json({ error: 'cluster_discovery_unconfigured' }, 503);
      return c.json(buildClusterDiscoveryDocument(config, now()), 200, cacheHeaders);
    } catch {
      return c.json({ error: 'cluster_discovery_unconfigured' }, 503);
    }
  });

  router.get(PRODUCT_PRM_PATH, (c) => {
    try {
      const config = options.resolve(c.req.raw);
      if (!config) return c.json({ error: 'cluster_discovery_unconfigured' }, 503);
      const document = buildClusterDiscoveryDocument(config, now());
      return c.json(buildProtectedResourceMetadata({
        resource: document.apiBase,
        authorizationServers: [document.issuer],
        scopesSupported: [...PRODUCT_API_SCOPES],
      }), 200, cacheHeaders);
    } catch {
      return c.json({ error: 'cluster_discovery_unconfigured' }, 503);
    }
  });

  return router;
};

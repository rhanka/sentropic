import { ALL_MCP_SCOPES } from '@sentropic/mcp-auth';

export const CLUSTER_DISCOVERY_VERSION = '0.4' as const;
export const CLUSTER_DISCOVERY_MAX_BYTES = 65_536 as const;
export const CLUSTER_DISCOVERY_DEFAULT_TTL_SECONDS = 3_600 as const;
export const CLUSTER_DISCOVERY_MAX_TTL_SECONDS = 86_400 as const;
export const DISCOVERY_CACHE_CONTROL = 'public, max-age=300' as const;
export const PRODUCT_PAIRING_SCOPES: readonly string[] = Object.freeze([
  'product:read',
  'git:live:read',
  'git:live:write',
  'memory:read',
  'remote:read',
  'pages:read',
]);
export const PRODUCT_API_SCOPES = [...PRODUCT_PAIRING_SCOPES, 'pages:artifacts:read'] as const;
export const PAGES_SERVICE_SCOPES: readonly string[] = Object.freeze([
  'openid',
  'offline_access',
  'pages:artifacts:read',
  'pages:artifacts:write',
]);
export const SESSION_TURN_SERVICE_SCOPES: readonly string[] = Object.freeze([
  'session:turn:submit',
  'session:turn:read',
]);
const MCP_SERVICE_SCOPES = [...ALL_MCP_SCOPES, 'offline_access'];
export type ClusterServiceTransport = 'mcp' | 'session-turn' | 'http';
export interface ClusterService {
  readonly transport: ClusterServiceTransport;
  readonly endpoint: string;
  readonly resource: string;
  readonly scopes: readonly string[];
}
export interface ClusterDiscoveryDocument {
  readonly version: typeof CLUSTER_DISCOVERY_VERSION;
  readonly clusterId: string;
  readonly clusterOrigin: string;
  readonly issuer: string;
  readonly apiBase: string;
  readonly services: Readonly<Record<string, ClusterService>>;
  readonly authorizedOrigins: readonly string[];
  readonly revision: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
}
export interface ClusterDiscoveryConfig {
  readonly clusterId: string;
  readonly clusterOrigin: string;
  readonly issuer: string;
  readonly revision?: number;
  readonly ttlSeconds?: number;
  readonly authorizedOrigins?: readonly string[];
  readonly pagesResource?: string;
}
export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const originOf = (value: string, label: string): string => {
  const url = new URL(value);
  if (url.protocol !== 'https:') throw new Error(`${label} must be https`);
  if (url.origin !== value || value.length > 2048) throw new Error(`${label} must be an origin without a path`);
  return value;
};
/** Build the exact v0.4 document, or throw: a route turns the throw into 503 unconfigured. */
export const buildClusterDiscoveryDocument = (
  config: ClusterDiscoveryConfig,
  now: Date,
): ClusterDiscoveryDocument => {
  if (!UUID_V4.test(config.clusterId)) throw new Error('clusterId must be a lowercase UUIDv4');
  const clusterOrigin = originOf(config.clusterOrigin, 'clusterOrigin');
  const issuer = originOf(config.issuer, 'issuer');
  const apiBase = `${clusterOrigin}/api/v1`;
  const revision = config.revision ?? 1;
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('revision must be >= 1');
  const ttlSeconds = config.ttlSeconds ?? CLUSTER_DISCOVERY_DEFAULT_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > CLUSTER_DISCOVERY_MAX_TTL_SECONDS) {
    throw new Error(`ttlSeconds must be 1..${CLUSTER_DISCOVERY_MAX_TTL_SECONDS}`);
  }
  const pagesResource = config.pagesResource ?? `${apiBase}/mcp/apps/pages`;
  const pagesOrigin = originOf(new URL(pagesResource).origin, 'pagesResource');
  if (pagesResource !== `${pagesOrigin}/api/v1/mcp/apps/pages`
    || Math.max(pagesResource.length, apiBase.length + '/auth/session/turn/v1'.length) > 2048) {
    throw new Error('Invalid cluster service URL');
  }
  const sessionTurnResource = `${apiBase}/auth/session/turn/v1`;
  const services: Record<string, ClusterService> = {
    pages: {
      transport: 'mcp',
      endpoint: pagesResource,
      resource: pagesResource,
      scopes: PAGES_SERVICE_SCOPES,
    },
    'session-turn': {
      transport: 'session-turn',
      endpoint: `${apiBase}/auth`,
      resource: sessionTurnResource,
      scopes: SESSION_TURN_SERVICE_SCOPES,
    },
    mcp: {
      transport: 'mcp',
      endpoint: `${apiBase}/mcp`,
      resource: `${apiBase}/mcp`,
      scopes: MCP_SERVICE_SCOPES,
    },
    product: {
      transport: 'http',
      endpoint: apiBase,
      resource: apiBase,
      scopes: PRODUCT_PAIRING_SCOPES,
    },
  };
  const authorizedOrigins = config.authorizedOrigins && config.authorizedOrigins.length > 0
    ? [...new Set(config.authorizedOrigins.map((value) => originOf(value, 'authorizedOrigins')))]
    : [clusterOrigin];
  if (authorizedOrigins.length > 64) throw new Error('Too many authorized origins');
  const destinations = [
    clusterOrigin,
    issuer,
    apiBase,
    ...Object.values(services).flatMap((service) => [service.endpoint, service.resource]),
  ];
  for (const destination of destinations) {
    const { origin } = new URL(destination);
    if (!authorizedOrigins.includes(origin)) {
      throw new Error(`authorizedOrigins must include ${origin}`);
    }
  }
  const issuedAt = Math.floor(now.getTime() / 1_000);
  const document: ClusterDiscoveryDocument = {
    version: CLUSTER_DISCOVERY_VERSION,
    clusterId: config.clusterId,
    clusterOrigin,
    issuer,
    apiBase,
    services,
    authorizedOrigins,
    revision,
    issuedAt,
    expiresAt: issuedAt + ttlSeconds,
  };
  if (Buffer.byteLength(JSON.stringify(document), 'utf8') >= CLUSTER_DISCOVERY_MAX_BYTES) {
    throw new Error('cluster discovery document exceeds 64 KiB');
  }
  return document;
};

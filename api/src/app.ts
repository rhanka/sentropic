import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import { env } from './config/env';
import { isOriginAllowed, parseAllowedOrigins } from './utils/cors';
import { applyAuthRateLimiters } from './middleware/auth-rate-limiters';
import { logger } from './logger';
import { createRemoteEvidenceRouter } from './routes/auth/remote-evidence';
import { authenticateBuilderHost, createProductArtifactBuilderRouter } from './routes/artifacts-builder';
import { pool } from './db/client';
import { builderCacheBlobs } from './services/artifacts/live/cache-storage';
import { createProductBuilder } from './services/artifacts/live/product-builder';
import { createInClusterKubernetes } from './services/artifacts/live/kubernetes';
import { LiveError } from './services/artifacts/live/records';
import { remoteRevocationError } from './services/auth/remote-revocation-error';
import { createClusterMeshPlugin } from '@sentropic/cluster-mesh';
import { clusterMeshAdapter } from './services/cluster-mesh-adapter';
import { sessionTurnPortsFor } from './services/chat/session-turn-wiring';
import { createProductSessionModule, SESSION_PATHS } from './routes/namespaces/session';
import { CLI_PATHS, productCliModule } from './routes/namespaces/cli';
import { MCP_PATHS, productMcpModule } from './routes/namespaces/mcp';
import {
  createOAuthNamespaceModule,
  createOAuthWellKnownProjection,
  OAUTH_PATHS,
} from './routes/namespaces/oauth';
import { productAuthPlugin } from './routes/namespaces/auth';
import { GW_PATHS, productGwModule } from './routes/namespaces/gw';
import { productChatModule } from './routes/namespaces/chat';
import { productTrackModule, TRACK_READ_PATHS } from './routes/namespaces/track';
import { productPaneModule } from './routes/pane';
import { PRODUCT_BASE_PATH, createProductRouter } from './routes/namespaces/product';
import { PRODUCT_GIT_PATH, createProductGitRouter } from './routes/namespaces/product-git';
import { productRouterPorts } from './routes/namespaces/product-ports';
import { createProductDiscoveryRouter, resolveClusterDiscoveryConfig } from './routes/namespaces/product-discovery';
import { registerProductHealth } from './services/product/server-snapshot';
import { productOrigins } from './routes/namespaces/product-auth';
import { MEMORY_FENCE_PATHS, productMemoryModule } from './routes/namespaces/memory';
import {
  LLM_MESH_ADMIN_PATHS,
  productLlmMeshModule,
} from './routes/namespaces/llm-mesh';
import { LLM_MESH_PATHS } from './routes/namespaces/llm-mesh-cutover';
import { productWorkflowsModule } from './routes/namespaces/workflows';
import {
  WORKFLOW_ADMIN_PATHS,
  WORKFLOW_PATHS,
} from './routes/namespaces/workflows-cutover';
import { productCommentsModule } from './routes/namespaces/comments';
import { COMMENTS_PATHS } from './routes/namespaces/comments-cutover';
import { createArtifactCommentsNamespaceRouter } from './routes/namespaces/artifact-comments';
import { productConnectorsModule } from './routes/namespaces/connectors';
import {
  CONNECTOR_ADMIN_PATHS,
  CONNECTOR_PATHS,
} from './routes/namespaces/connectors-cutover';
import {
  AGENT_ADMIN_PATHS,
  AGENT_PATHS,
  productAgentsModule,
} from './routes/namespaces/agents';
import { productStreamsModule, STREAM_PATHS } from './routes/namespaces/streams';
import { LOCK_PATHS, productLocksModule } from './routes/namespaces/locks';
import { BUSINESS_PATHS, productBusinessModule } from './routes/namespaces/business';
import {
  ANALYTICS_EDITOR_PATHS,
  ANALYTICS_PATHS,
  productAnalyticsModule,
} from './routes/namespaces/analytics';
import {
  productWorkspacesModule,
  WORKSPACE_EDITOR_PATHS,
  WORKSPACE_PATHS,
} from './routes/namespaces/workspaces';
import {
  CONFIG_ADMIN_PATHS,
  CONFIG_PATHS,
  productConfigModule,
} from './routes/namespaces/config-module';
import {
  DOCUMENT_PATHS,
  productDocumentsModule,
} from './routes/namespaces/documents';
import {
  productTransfersModule,
  TRANSFER_PATHS,
} from './routes/namespaces/transfers-module';
import {
  CLIENT_ADMIN_PATHS,
  CLIENT_EDITOR_PATHS,
  CLIENT_PATHS,
  productClientsModule,
} from './routes/namespaces/clients-module';
import {
  ADMIN_APP_PATHS,
  ADMIN_PATHS,
  ADMIN_TENANT_METRICS_PATHS,
  productAdminModule,
} from './routes/namespaces/admin-module';
import {
  createProductHealthNamespaceModule,
  HEALTH_PATHS,
} from './routes/namespaces/health';
import { APP_PATHS, productAppsModule } from './routes/namespaces/apps-module';
import { CATALOG_PATHS, productCatalogModule } from './routes/namespaces/catalog-module';
import { productResourcesModule, RESOURCE_PATHS } from './routes/namespaces/resources-module';
import { clusterMeshLiveQualificationRouter } from './routes/cluster-mesh-live-qualification';
import { createOpsJobFailuresRouter } from './routes/ops-job-failures';
import { createRemoteWorkspaceVerifyRouter } from './routes/remote-workspace-verify';
import { INVITATIONS_BASE_PATH, createProductInvitationsRouter } from './routes/invitations';
import { createProductGitHubAppLease, createProductGitHubAppRouter } from './routes/github-app';
import { isGitHubAppPath } from './services/cluster-mesh/github-app-host';
import {
  ReceiverRefusal,
  createProductSessionContentReceiver,
  refusalBody,
  refusalStatus,
} from './routes/session-content/receiver';
import { createPerAppMcpRouter } from './routes/namespaces/mcp-apps';
import { createPanelRouter } from './services/artifacts/artifact-panel';
import { loadAppRegistrationsFromEnv } from './services/artifacts/app-registration';

const authPlugin = productAuthPlugin();

export interface PrivilegedPathFence {
  readonly name: string;
  readonly paths: readonly string[];
  readonly pathPrefixes: readonly string[];
}

export interface RootMountedNamespaceRegistration {
  readonly namespace: string;
  readonly module: typeof productLlmMeshModule;
  readonly authPaths: readonly string[] | null;
  readonly authorPaths?: readonly string[];
  readonly privilegedFences?: readonly PrivilegedPathFence[];
}

export interface PrefixMountedNamespaceRegistration extends RootMountedNamespaceRegistration {
  readonly mount: string;
}

const productOAuthModule = createOAuthNamespaceModule({
  compositionRoot: 'product',
  publicPath: '/api/v1/oauth',
});

// Resolved in the product composition root, so the namespace factory the standalone IdP imports
// carries no product service graph.
const productSessionModule = createProductSessionModule(sessionTurnPortsFor('product') ?? null);

export const PREFIX_MOUNTED_NAMESPACE_REGISTRY = [
  { namespace: '/session', module: productSessionModule, mount: '/auth', authPaths: SESSION_PATHS },
  { namespace: '/cli', module: productCliModule, mount: '/cli', authPaths: CLI_PATHS },
  { namespace: '/mcp', module: productMcpModule, mount: '/mcp', authPaths: MCP_PATHS },
  { namespace: '/oauth', module: productOAuthModule, mount: '/oauth', authPaths: OAUTH_PATHS },
  { namespace: '/gw', module: productGwModule, mount: '/gw', authPaths: GW_PATHS },
  { namespace: '/chat', module: productChatModule, mount: '/chat', authPaths: null },
  {
    namespace: '/track',
    module: productTrackModule,
    mount: '/track',
    authPaths: TRACK_READ_PATHS,
  },
  {
    namespace: '/memory',
    module: productMemoryModule,
    mount: '/memory',
    authPaths: MEMORY_FENCE_PATHS,
  },
] as const satisfies readonly PrefixMountedNamespaceRegistration[];

// The unavailable generation is a typed constant, not a widened string:
// its status is the literal 'unavailable' (row 22 r3, D7).
export const UNAVAILABLE_CLUSTER_MESH_GENERATION = Object.freeze({
  generationId: 'cluster-mesh-unavailable',
  status: 'unavailable',
} as const);

const productHealthModule = createProductHealthNamespaceModule({
  state: {
    snapshot: () => buildProductHealthSnapshot(
      clusterMeshAdapter.sessionControl?.runtime.generation,
    ),
  },
});

export const ROOT_MOUNTED_NAMESPACE_REGISTRY = [
  {
    namespace: '/health',
    module: productHealthModule,
    authPaths: HEALTH_PATHS,
    authorPaths: HEALTH_PATHS,
  },
  {
    namespace: '/apps',
    module: productAppsModule,
    authPaths: APP_PATHS,
    authorPaths: APP_PATHS,
    privilegedFences: [{
      name: 'app-admin',
      paths: APP_PATHS,
      pathPrefixes: ['/apps'],
    }],
  },
  {
    namespace: '/catalog',
    module: productCatalogModule,
    authPaths: CATALOG_PATHS,
    authorPaths: CATALOG_PATHS,
  },
  {
    namespace: '/resources',
    module: productResourcesModule,
    authPaths: RESOURCE_PATHS,
    authorPaths: RESOURCE_PATHS,
  },
  {
    namespace: '/admin',
    module: productAdminModule,
    authPaths: ADMIN_PATHS,
    authorPaths: ADMIN_PATHS,
    privilegedFences: [
      {
        name: 'app-admin',
        paths: ADMIN_APP_PATHS,
        pathPrefixes: ['/admin/reset', '/admin/stats', '/admin/users'],
      },
      {
        name: 'admin',
        paths: ADMIN_TENANT_METRICS_PATHS,
        pathPrefixes: ['/admin/tenant-resolution-metrics'],
      },
    ],
  },
  {
    namespace: '/clients',
    module: productClientsModule,
    authPaths: CLIENT_PATHS,
    privilegedFences: [
      { name: 'admin', paths: CLIENT_ADMIN_PATHS, pathPrefixes: ['/cowork-desktop/channel', '/settings/vscode-extension-token'] },
      { name: 'editor', paths: CLIENT_EDITOR_PATHS, pathPrefixes: ['/vscode-extension/workspace-mapping/code-workspace'] },
    ],
  },
  {
    namespace: '/transfers',
    module: productTransfersModule,
    authPaths: TRANSFER_PATHS,
  },
  {
    namespace: '/documents',
    module: productDocumentsModule,
    authPaths: DOCUMENT_PATHS,
  },
  {
    namespace: '/config',
    module: productConfigModule,
    authPaths: CONFIG_PATHS,
    privilegedFences: [{
      name: 'admin',
      paths: CONFIG_ADMIN_PATHS,
      pathPrefixes: ['/settings', '/business-config', '/ai-settings'],
    }],
  },
  {
    namespace: '/auth',
    module: authPlugin.module,
    authPaths: null,
  },
  {
    namespace: '/llm-mesh',
    module: productLlmMeshModule,
    authPaths: LLM_MESH_PATHS,
    privilegedFences: [{
      name: 'admin',
      paths: LLM_MESH_ADMIN_PATHS,
      pathPrefixes: ['/settings/provider-connections'],
    }],
  },
  {
    namespace: '/workflows',
    module: productWorkflowsModule,
    authPaths: WORKFLOW_PATHS,
    privilegedFences: [{
      name: 'admin',
      paths: WORKFLOW_ADMIN_PATHS,
      pathPrefixes: ['/workspace-types'],
    }],
  },
  {
    namespace: '/comments',
    module: productCommentsModule,
    authPaths: COMMENTS_PATHS,
  },
  {
    namespace: '/connectors',
    module: productConnectorsModule,
    authPaths: CONNECTOR_PATHS,
    privilegedFences: [{
      name: 'admin',
      paths: CONNECTOR_ADMIN_PATHS,
      pathPrefixes: ['/settings/connector-accounts'],
    }],
  },
  {
    namespace: '/agents',
    module: productAgentsModule,
    authPaths: AGENT_PATHS,
    privilegedFences: [{
      name: 'admin',
      paths: AGENT_ADMIN_PATHS,
      pathPrefixes: ['/prompts'],
    }],
  },
  {
    namespace: '/streams',
    module: productStreamsModule,
    authPaths: STREAM_PATHS,
  },
  {
    namespace: '/locks',
    module: productLocksModule,
    authPaths: LOCK_PATHS,
  },
  {
    namespace: '/business',
    module: productBusinessModule,
    authPaths: BUSINESS_PATHS,
  },
  {
    namespace: '/analytics',
    module: productAnalyticsModule,
    authPaths: ANALYTICS_PATHS,
    privilegedFences: [{
      name: 'editor',
      paths: ANALYTICS_EDITOR_PATHS,
      pathPrefixes: ['/analytics/executive-summary'],
    }],
  },
  {
    namespace: '/workspaces',
    module: productWorkspacesModule,
    authPaths: WORKSPACE_PATHS,
    privilegedFences: [{
      name: 'editor',
      paths: WORKSPACE_EDITOR_PATHS,
      pathPrefixes: [
        '/workspaces/:id/gate-config',
        '/workspaces/:id/hide',
        '/workspaces/:id/unhide',
        '/workspaces/:id/members/:userId',
      ],
    }],
  },
] as const satisfies readonly RootMountedNamespaceRegistration[];

export const MOUNTED_NAMESPACE_REGISTRY = [
  ...PREFIX_MOUNTED_NAMESPACE_REGISTRY,
  ...ROOT_MOUNTED_NAMESPACE_REGISTRY,
] as const;

registerProductHealth(() => buildProductHealthSnapshot(clusterMeshAdapter.sessionControl?.runtime.generation));

// Internally consistent health snapshot (D7): without a live generation no
// namespace is routed, so every module reports disabled instead of an
// enabled-but-unrouted entry a consumer could mistake for reachable.
export function buildProductHealthSnapshot(
  generation: { readonly generationId: string; readonly status: string } | undefined,
) {
  return {
    generation: generation ?? UNAVAILABLE_CLUSTER_MESH_GENERATION,
    modules: MOUNTED_NAMESPACE_REGISTRY.map(({ namespace, module }) => ({
      namespace,
      enabled: generation ? module.enabled : false,
    })),
  };
}

export const ROOT_MOUNT_REMAPS = Object.fromEntries(
  ROOT_MOUNTED_NAMESPACE_REGISTRY.map(({ namespace }) => [namespace, '/']),
);

export const app = new Hono();
app.onError((error, c) => {
  if (error instanceof ReceiverRefusal) {
    return c.json(refusalBody(error), refusalStatus(error.family, error.code) as never);
  }
  return remoteRevocationError(error, c);
});
const httpLogEnabled = env.HTTP_LOG !== 'false' && env.HTTP_LOG !== '0';

// Parse allowed origins from environment variable
const allowedOrigins = parseAllowedOrigins(env.CORS_ALLOWED_ORIGINS);

// Security Headers (CSP, HSTS, COOP)
// secureHeaders() returns a middleware — invoke the factory ONCE, register the result.
// NOTE: CORP and COEP are NOT set here because they block legitimate cross-origin
// API requests from the frontend (e.g. localhost:5173 → localhost:8787).
const productSecureHeaders = secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'", "'unsafe-inline'"],
    connectSrc: ["'self'", "https://*.sent-tech.ca"],
    styleSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", "data:", "https:"],
    fontSrc: ["'self'"],
    objectSrc: ["'none'"],
    baseUri: ["'self'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"],
    upgradeInsecureRequests: [],
  },
  strictTransportSecurity: 'max-age=31536000; includeSubDomains; preload',
  crossOriginOpenerPolicy: 'same-origin',
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: false,
  xContentTypeOptions: 'nosniff',
  xFrameOptions: 'DENY',
  xXssProtection: '1; mode=block',
  referrerPolicy: 'strict-origin-when-cross-origin',
});
// SG0-app paths carry their own stricter header set (the manifest form posts
// to github.com; same-origin referrers). secureHeaders writes AFTER next(), so it must
// not run on those paths at all, or it overwrites them (A-LIVE W1).
app.use('*', (c, next) => (isGitHubAppPath(c.req.path) ? next() : productSecureHeaders(c, next)));

// Global HTTP logging (opt-in)
app.use('*', async (c, next) => {
  if (!httpLogEnabled) return next();
  // SG0-app host paths never enter http logs: refs, callback states, manifest
  // codes and installation ids are credential-shaped (A-LIVE W1 / G0 v3 §2.7).
  if (isGitHubAppPath(c.req.path)) return next();
  const startedAt = Date.now();
  const method = c.req.method;
  const path = c.req.path;
  const workspaceId = c.req.query('workspace_id') || null;
  try {
    await next();
  } finally {
    if (method !== 'OPTIONS') {
      const status = c.res?.status ?? 0;
      logger.info(
        { method, path, status, workspaceId, ms: Date.now() - startedAt },
        'http'
      );
    }
  }
});

// Custom CORS middleware (strict mode with credentials)
app.use('*', async (c, next) => {
  const origin = c.req.header('Origin');
  const method = c.req.method;

  // Handle preflight OPTIONS requests
  if (method === 'OPTIONS') {
    // The answer varies per Origin (and per requested headers, which are
    // echoed): caches must key on both. (Security fix 30/11, R3 finding 4.)
    c.header('Vary', 'Origin, Access-Control-Request-Headers');
    if (origin && isOriginAllowed(origin, allowedOrigins)) {
      const requestedHeaders = c.req.header('Access-Control-Request-Headers');
      const allowHeaders = requestedHeaders
        ? requestedHeaders
            .split(',')
            .map((h) => h.trim())
            .filter(Boolean)
            .join(',')
        : 'Content-Type,Authorization,X-App-Locale';
      c.header('Access-Control-Allow-Origin', origin);
      c.header('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      c.header('Access-Control-Allow-Headers', allowHeaders);
      c.header('Access-Control-Allow-Credentials', 'true');
      c.header('Access-Control-Max-Age', '86400');
    }
    return c.body(null, 204);
  }

  await next();

  // Apply CORS headers to the final response. Some routes forward raw Response
  // objects, so headers set before next() would otherwise be lost.
  // Vary: Origin is set whenever an Origin was presented (allowed or not),
  // since the ACAO answer differs per origin. (R3 finding 4.)
  if (origin) {
    const existing = c.res.headers.get('Vary');
    c.res.headers.set('Vary', existing && existing.includes('Origin') ? existing : existing ? `${existing}, Origin` : 'Origin');
    if (isOriginAllowed(origin, allowedOrigins)) {
      c.res.headers.set('Access-Control-Allow-Origin', origin);
      c.res.headers.set('Access-Control-Allow-Credentials', 'true');
    }
  }
});

// Auth rate limiters are shared with the standalone IdP (apps/auth-idp) — see
// api/src/middleware/auth-rate-limiters.ts. Order matters; the helper owns it.
applyAuthRateLimiters(app);
app.route('/api/v1/auth/session/remote-action-evidence', createRemoteEvidenceRouter({ role: 'product' }));
// A-LIVE W7 (M3-B): builder host build API under /api/v1/artifacts/builder, behind
// the artifacts:builder S2S guard and the default-deny host bindings. Without
// ARTIFACT_BUILDER_ENABLED=1 no builder service is composed, so a bound host gets
// 503 builder_unavailable; with it, an incomplete configuration refuses GRACEFULLY
// (F2): the refusal is logged naming the variable and the API keeps serving.
const productBuilder = createProductBuilder(process.env, {
  pool, cacheBlobs: builderCacheBlobs, authenticate: authenticateBuilderHost,
  kubernetes: placement => createInClusterKubernetes(placement), gitHubApp: createProductGitHubAppLease(),
  // Codes and reasons only: a builder error never carries a key, a token or a body.
  log: (event, error) => logger.error({ event, code: error instanceof LiveError ? error.code : 'unknown',
    reason: error instanceof LiveError ? error.reason : undefined }, event),
});
app.route('/', createProductArtifactBuilderRouter(productBuilder));
if (productBuilder) {
  const scheduler = productBuilder.start();
  process.once('exit', () => scheduler.stop());
}

app.route('/.well-known', createOAuthWellKnownProjection({
  compositionRoot: 'product',
  publicPath: '/api/v1/oauth',
}));
// CLI5 Interface 1: the public cluster discovery document and Audience #1's RFC 9728 metadata.
// Both stay unauthenticated by contract and answer 503 when the deployment is not a cluster.
app.route('/.well-known', createProductDiscoveryRouter({
  resolve: () => resolveClusterDiscoveryConfig({ ...productOrigins(), env: process.env }),
}));
// One mounts map is handed to both cluster-mesh plugin instances, so it is
// frozen at declaration: neither registration can mutate it to remap one
// mount (row 22 r3, D3).
export const PRODUCT_CLUSTER_MESH_MOUNTS = Object.freeze({
  '/session': '/auth',
  ...ROOT_MOUNT_REMAPS,
} as const);
app.route('/api/v1/cluster-mesh/qualification', clusterMeshLiveQualificationRouter);
// Notify L1: service-authenticated OpsJobFailureV1 ingestion (`POST /api/v1/ops/ingest`).
app.route('/api/v1/ops', createOpsJobFailuresRouter());
// Remote M1 S3: service-authenticated, tenant-bound workspace verification (`GET /api/v1/workspaces/:id/remote-verify`).
app.route('/api/v1', createRemoteWorkspaceVerifyRouter());
// CLI5 Interfaces 2 & 3: member doctor and app catalog on Audience #1 (`product:read`).
app.route(PRODUCT_BASE_PATH, createProductRouter(productRouterPorts()));
app.route(PRODUCT_GIT_PATH, createProductGitRouter(productRouterPorts()));
// Platform invitation route (r5 N11): dispatch rule plus service guard and
// default-deny product binding, mounted directly like the builder route.
app.route(INVITATIONS_BASE_PATH, createProductInvitationsRouter());
// A-LIVE W1 (M2-S): mounted SG0-app enrollment host on the public origin
// (`/api/v1/github-app/*`, reached through the ui nginx /api/v1/ proxy). Code
// only until the GB4-P go (A-LIVE §10): without its env vars and a provisioned
// custody key the composition is absent and the origin serves nothing here.
const productGitHubAppRouter = createProductGitHubAppRouter();
if (productGitHubAppRouter) app.route('/', productGitHubAppRouter);
// RC2.receiver: frozen source routes + source/browser/relay middleware separation.
// Source-gaps stay fail-closed in product (no public direct access to the inner mount).
app.route('/', createProductSessionContentReceiver().app);
// Both cluster-mesh plugins share one runtime and one mounts map. Without
// session control there is no runtime: skip both mounts so the API still
// boots and every mesh path degrades to 404 instead of throwing at import.
type ProductClusterMeshRuntime = Parameters<typeof createClusterMeshPlugin>[0]['runtime'];
const productClusterMeshRuntime = clusterMeshAdapter.sessionControl?.runtime;
export const mountProductClusterMeshPrefix = (
  target: Hono,
  runtime: ProductClusterMeshRuntime | undefined,
): void => {
  if (!runtime) return;
  target.route('/api/v1', createClusterMeshPlugin({
    runtime,
    namespaces: MOUNTED_NAMESPACE_REGISTRY.map(({ module }) => module),
    mounts: PRODUCT_CLUSTER_MESH_MOUNTS,
  }));
};
mountProductClusterMeshPrefix(app, productClusterMeshRuntime);
// 6A-S1d (row 22): the memory projection is served at both product mounts —
// the /api/v1/memory prefix mount above and the direct mesh root /memory —
// through the same productMemoryModule and the same mounts map, so both
// mounts share one composition handler chain and one auth fence. The mounts
// map carries no /memory entry, so both plugins mount the module at its own
// namespace. The plugin contributes only namespaced routes (no '*' handler),
// so mounting it at '/' cannot change unrelated product routes.
export const mountProductMemoryRoot = (
  target: Hono,
  runtime: ProductClusterMeshRuntime | undefined,
): void => {
  if (!runtime) return;
  target.route('/', createClusterMeshPlugin({
    runtime,
    namespaces: [productMemoryModule],
    mounts: PRODUCT_CLUSTER_MESH_MOUNTS,
  }));
};
mountProductMemoryRoot(app, productClusterMeshRuntime);
app.route('/api/v1', createArtifactCommentsNamespaceRouter());
// Pane reader (lots 6-8): owner/node reads outside the conversation-workspace
// binding. The pane router enforces its own session-principal authentication,
// so it mounts directly like the other product-owned routers above.
app.route('/api/v1/pane', productPaneModule.createRouter());
const perAppRegistrationLoader = (slug: string) =>
  loadAppRegistrationsFromEnv().loaded.find((registration) => registration.appSlug === slug);
app.route('/', createPerAppMcpRouter(perAppRegistrationLoader));
app.route('/', createPanelRouter(perAppRegistrationLoader));

app.get('/', (c) => c.json({ name: 'Sentropic API', version: '0.1.0' }));

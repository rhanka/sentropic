import type { VerifiedInvocationContextPort } from './verified-invocation-context.js';

export const CLUSTER_MESH_NAMESPACES = [
  '/mcp',
  '/gw',
  '/focus',
  '/llm-mesh',
  '/track',
  '/memory',
  '/session',
  '/oauth',
  '/auth',
  '/workflows',
  '/agents',
  '/cli',
  '/chat',
  '/streams',
  '/comments',
  '/locks',
  '/business',
  '/analytics',
  '/workspaces',
  '/config',
  '/documents',
  '/transfers',
  '/connectors',
  '/clients',
  '/admin',
  '/health',
  '/apps',
  '/catalog',
  '/resources',
  '/pages',
] as const;

export type ClusterMeshNamespace = (typeof CLUSTER_MESH_NAMESPACES)[number];

export interface ClusterMeshRouterFactoryInput<
  TContextPort = VerifiedInvocationContextPort,
  TReceiptPort = unknown,
> {
  readonly context: TContextPort;
  readonly receipts: TReceiptPort;
  readonly generationId?: string;
}

/**
 * One protocol upgrade (WebSocket or equivalent) the mesh routes to a
 * namespace. The mesh host owns the listener and the socket; the namespace
 * only decides what happens on the paths it declares.
 */
export interface ClusterMeshUpgradeRequest {
  /** Request target as received, query string included. */
  readonly url: string;
  readonly method: string;
  /** Absolute pathname of the upgrade request. */
  readonly path: string;
  /** The namespace-relative declared path that matched (e.g. `/ws/v1`). */
  readonly route: string;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
}

/**
 * The namespace-side upgrade surface. A host with no upgrade support (or a
 * disabled namespace) simply has none, so nothing is mounted on that seam.
 */
export interface ClusterMeshNamespaceUpgrade<TSocket = unknown> {
  /** Namespace-relative paths this namespace answers upgrades for. */
  readonly paths: readonly string[];
  handle(request: ClusterMeshUpgradeRequest, socket: TSocket): void | Promise<void>;
}

export interface ClusterMeshNamespaceModule<
  TRouter = unknown,
  TContextPort = VerifiedInvocationContextPort,
  TReceiptPort = unknown,
  TSocket = unknown,
> {
  readonly namespace: ClusterMeshNamespace;
  readonly enabled: boolean;
  createRouter(input: ClusterMeshRouterFactoryInput<TContextPort, TReceiptPort>): TRouter;
  /**
   * Optional upgrade seam, resolved only for an enabled namespace: a disabled
   * feature exposes nothing and the host mounts nothing on its paths.
   */
  createUpgrade?(
    input: ClusterMeshRouterFactoryInput<TContextPort, TReceiptPort>,
  ): ClusterMeshNamespaceUpgrade<TSocket> | undefined;
}

import type { ClusterMeshNamespaceUpgrade, VerifiedInvocationContextPort } from '@sentropic/contracts';
import type { InvocationReceiptPort } from '@sentropic/events';
import { Hono } from 'hono';
import type { ClusterMeshHonoNamespaceModule, ClusterMeshUpgradeSocket } from '../hono/plugin.js';
import { REMOTE_MOUNT_MAP_V1, createRemoteRootRoutes } from '../remote/assembly-contract.js';
import type { RemoteUpgradeAdapter } from '../remote/assembly-contract.js';
import { disabledNamespaceModule } from './disabled.js';

export interface RemoteRouterInput {
  readonly context: VerifiedInvocationContextPort;
  readonly receipts: InvocationReceiptPort;
  readonly generationId?: string;
}

export interface RemoteNamespaceRouterOptions {
  /** The `/apps` enrolment router, mounted at the namespace root like `composeRemoteRoot`. */
  readonly enrolmentRouter: Hono;
  readonly authRouter: Hono;
  readonly uiRouter: Hono;
  readonly upgradeAdapter: RemoteUpgradeAdapter;
}

/**
 * The remote-control route surface of `composeRemoteRoot`, without nesting the
 * plugin: `createRemoteRootRoutes` mounts the same auth router, the same two
 * upgrade decisions, the namespace root app and the UI router, in the same
 * order, so the mesh-mounted feature answers exactly what the standalone
 * Remote root answers and the two compositions cannot drift.
 */
export function createRemoteNamespaceRouter(options: RemoteNamespaceRouterOptions): Hono {
  return createRemoteRootRoutes({
    rootRouter: options.enrolmentRouter,
    authRouter: options.authRouter,
    uiRouter: options.uiRouter,
    upgradeAdapter: options.upgradeAdapter,
  });
}

export interface RemoteNamespaceOptions {
  readonly enabled: boolean;
  /** Host-injected HTTP router factory; not invoked for a disabled namespace. */
  readonly createRouter: (input: RemoteRouterInput) => Hono;
  /** Host-injected upgrade surface (WebSocket and trunk); not invoked for a disabled namespace. */
  readonly createUpgrade?: (input: RemoteRouterInput) => ClusterMeshNamespaceUpgrade<ClusterMeshUpgradeSocket> | undefined;
}

/**
 * Prepares the remote-control feature on the mutualized Cluster Mesh instance.
 * It keeps the Remote mount map (`/apps` mounted at `/`) so the same public
 * URLs serve, and remote control shares the process, the runtime and therefore
 * the accounts and the PostgreSQL server with its neighbours. A disabled feature mounts
 * neither routes nor upgrades.
 */
export function createRemoteNamespaceModule(options: RemoteNamespaceOptions): ClusterMeshHonoNamespaceModule {
  const namespace = REMOTE_MOUNT_MAP_V1.pluginNamespace;
  if (!options.enabled) return disabledNamespaceModule(namespace);
  return {
    namespace,
    enabled: true,
    createRouter: ({ context, receipts, generationId }) => options.createRouter({
      context,
      receipts,
      ...(generationId !== undefined ? { generationId } : {}),
    }),
    createUpgrade: options.createUpgrade
      ? ({ context, receipts, generationId }) => options.createUpgrade?.({
        context,
        receipts,
        ...(generationId !== undefined ? { generationId } : {}),
      })
      : undefined,
  };
}

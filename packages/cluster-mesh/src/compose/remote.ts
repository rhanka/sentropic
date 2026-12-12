import type { ClusterMeshNamespaceUpgrade, VerifiedInvocationContextPort } from '@sentropic/contracts';
import type { InvocationReceiptPort } from '@sentropic/events';
import { Hono } from 'hono';
import type { ClusterMeshHonoNamespaceModule, ClusterMeshUpgradeSocket } from '../hono/plugin.js';
import { REMOTE_MOUNT_MAP_V1 } from '../remote/assembly-contract.js';
import type { RemoteUpgradeAdapter } from '../remote/assembly-contract.js';
import { disabledNamespaceModule } from './disabled.js';

export interface RemoteRouterInput {
  readonly context: VerifiedInvocationContextPort;
  readonly receipts: InvocationReceiptPort;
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
 * plugin: the same mount map, the same order (auth, both upgrade decisions,
 * enrolment, UI) so the mesh-mounted feature answers exactly what the
 * standalone Remote root answers.
 */
export function createRemoteNamespaceRouter(options: RemoteNamespaceRouterOptions): Hono {
  const app = new Hono();
  app.route(REMOTE_MOUNT_MAP_V1.authBase, options.authRouter);
  app.get(REMOTE_MOUNT_MAP_V1.trunkUpgradePath, async (c) => {
    const decision = await options.upgradeAdapter.handleTrunkUpgrade(c.req.raw);
    return decision.ok ? (decision.response ?? c.json(decision, 200)) : c.json({ error: decision.code }, decision.status);
  });
  app.get(REMOTE_MOUNT_MAP_V1.browserUpgradePath, async (c) => {
    const decision = await options.upgradeAdapter.handleBrowserUpgrade(c.req.raw);
    return decision.ok ? (decision.response ?? c.json(decision, 200)) : c.json({ error: decision.code }, decision.status);
  });
  app.route(REMOTE_MOUNT_MAP_V1.root, options.enrolmentRouter);
  app.route(REMOTE_MOUNT_MAP_V1.root, options.uiRouter);
  return app;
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
 * the accounts and the PostgreSQL server with Pages. A disabled feature mounts
 * neither routes nor upgrades.
 */
export function createRemoteNamespaceModule(options: RemoteNamespaceOptions): ClusterMeshHonoNamespaceModule {
  const namespace = REMOTE_MOUNT_MAP_V1.pluginNamespace;
  if (!options.enabled) return disabledNamespaceModule(namespace);
  return {
    namespace,
    enabled: true,
    createRouter: ({ context, receipts }) => options.createRouter({ context, receipts }),
    createUpgrade: options.createUpgrade
      ? ({ context, receipts }) => options.createUpgrade?.({ context, receipts })
      : undefined,
  };
}

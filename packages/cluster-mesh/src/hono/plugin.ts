import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type {
  ClusterMeshNamespaceModule,
  VerifiedInvocationContextPort,
} from '@sentropic/contracts';
import type { InvocationReceiptPort } from '@sentropic/events';
import { Hono } from 'hono';
import type { ClusterMeshRuntime } from '../runtime/generation.js';
import { createNamespaceRegistry } from '../runtime/namespace-registry.js';
import { resolveNamespaceMount, type ClusterMeshMountMap } from './mounts.js';

/** The Node upgrade triple a mesh host hands to a namespace upgrade surface. */
export interface ClusterMeshUpgradeSocket {
  readonly request: IncomingMessage;
  readonly socket: Duplex;
  readonly head: Buffer;
  /**
   * Aborts when the owning generation drains. A namespace that admits
   * asynchronously refuses the upgrade on abort, whatever it is waiting for.
   */
  readonly signal?: AbortSignal;
  /**
   * `false` once the host stopped accepting. A namespace that admits
   * asynchronously re-reads it after its last wait, before the handshake.
   */
  readonly accepting?: () => boolean;
}

export type ClusterMeshHonoNamespaceModule = ClusterMeshNamespaceModule<
  Hono,
  VerifiedInvocationContextPort,
  InvocationReceiptPort,
  ClusterMeshUpgradeSocket
>;

export interface ClusterMeshPluginOptions {
  readonly runtime: ClusterMeshRuntime;
  readonly namespaces: readonly ClusterMeshHonoNamespaceModule[];
  readonly mounts?: ClusterMeshMountMap;
}

export function createClusterMeshPlugin(options: ClusterMeshPluginOptions): Hono {
  const plugin = new Hono();
  const registry = createNamespaceRegistry(options.namespaces);
  // The generation is optional in the namespace contract: hosts that predate it
  // keep mounting, and a namespace that requires it refuses to start without it.
  const generationId = (options.runtime as Partial<ClusterMeshRuntime>).generation?.generationId;
  for (const module of registry.enabled()) {
    const router = module.createRouter({
      context: options.runtime.context,
      receipts: options.runtime.receiptPort,
      ...(generationId === undefined ? {} : { generationId }),
    });
    const mount = resolveNamespaceMount(options.mounts, module.namespace);
    plugin.route(mount === '' ? '/' : mount, router);
  }
  return plugin;
}

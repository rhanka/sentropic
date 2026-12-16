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
  for (const module of registry.enabled()) {
    const router = module.createRouter({
      context: options.runtime.context,
      receipts: options.runtime.receiptPort,
      generationId: options.runtime.generation.generationId,
    });
    const mount = resolveNamespaceMount(options.mounts, module.namespace);
    plugin.route(mount === '' ? '/' : mount, router);
  }
  return plugin;
}

import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type {
  ClusterMeshNamespaceUpgrade,
  VerifiedInvocationContextPort,
} from '@sentropic/contracts';
import type { InvocationReceiptPort } from '@sentropic/events';
import type { ClusterMeshHonoNamespaceModule, ClusterMeshUpgradeSocket } from './plugin.js';
import { resolveNamespaceMount, type ClusterMeshMountMap } from './mounts.js';
import { createNamespaceRegistry } from '../runtime/namespace-registry.js';

export interface ClusterMeshUpgradeBridgeOptions {
  readonly namespaces: readonly ClusterMeshHonoNamespaceModule[];
  readonly mounts?: ClusterMeshMountMap;
  /** The same account ports the HTTP routers receive: one instance, one context. */
  readonly context: VerifiedInvocationContextPort;
  readonly receipts: InvocationReceiptPort;
  readonly generationId?: string;
  /** `false` while the instance drains: every upgrade is refused with 503. */
  readonly accept?: () => boolean;
  /**
   * The generation's drain signal. Once aborted every upgrade is refused with
   * 503, and the namespaces cancel the admissions they still have in flight.
   */
  readonly signal?: AbortSignal;
  readonly log?: (message: string) => void;
}

export interface ClusterMeshUpgradeBridge {
  /** Absolute paths this bridge answers upgrades for, sorted; empty when nothing is enabled. */
  readonly paths: readonly string[];
  /** Node `'upgrade'` listener for the mesh HTTP server. */
  handle(request: IncomingMessage, socket: Duplex, head: Buffer): void;
}

interface Route {
  readonly upgrade: ClusterMeshNamespaceUpgrade<ClusterMeshUpgradeSocket>;
  /** The namespace-relative path that declared this public path. */
  readonly declared: string;
}

const statusLines = {
  404: '404 Not Found',
  503: '503 Service Unavailable',
} as const;

function refuse(socket: Duplex, status: keyof typeof statusLines): void {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${statusLines[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

// Upgrade paths are declared namespace-relative, so the same mount resolution
// the HTTP plugin applies to the router resolves their public path (B1).

/**
 * Routes Node `upgrade` events to the enabled namespaces that declare an
 * upgrade surface. The mesh owns path resolution, refusal and drain; each
 * namespace owns its protocol inside `handle`. A disabled namespace declares
 * nothing, so no path is mounted for it.
 */
export function createClusterMeshUpgradeBridge(options: ClusterMeshUpgradeBridgeOptions): ClusterMeshUpgradeBridge {
  const log = options.log ?? (() => undefined);
  const accepting = () => !options.signal?.aborted && (options.accept?.() ?? true);
  const registry = createNamespaceRegistry(options.namespaces);
  const routes = new Map<string, Route>();
  for (const module of registry.enabled()) {
    const upgrade = module.createUpgrade?.({
      context: options.context,
      receipts: options.receipts,
      ...(options.generationId !== undefined ? { generationId: options.generationId } : {}),
    });
    if (!upgrade) continue;
    const prefix = resolveNamespaceMount(options.mounts, module.namespace);
    for (const declared of upgrade.paths) {
      const publicPath = `${prefix}${declared}`;
      if (routes.has(publicPath)) throw new Error(`Duplicate Cluster Mesh upgrade path: ${publicPath}`);
      routes.set(publicPath, { upgrade, declared });
    }
  }

  return {
    paths: [...routes.keys()].sort(),
    handle(request, socket, head) {
      // Node detaches its own listeners before `'upgrade'`: without one here, a
      // client reset during a refusal or a pending admission is an uncaught
      // error. The socket destroys itself, so there is nothing else to do.
      socket.on('error', () => undefined);
      if (!accepting()) {
        refuse(socket, 503);
        return;
      }
      const url = request.url ?? '/';
      const path = url.split('?', 1)[0];
      const route = routes.get(path);
      if (!route) {
        refuse(socket, 404);
        return;
      }
      const fail = () => {
        // Never surface handler internals (paths, headers, credentials) in logs.
        log(`Cluster Mesh upgrade failed on ${path}`);
        socket.destroy();
      };
      try {
        const settled = route.upgrade.handle({
          url,
          method: request.method ?? 'GET',
          path,
          route: route.declared,
          headers: request.headers,
        }, { request, socket, head, accepting, ...(options.signal ? { signal: options.signal } : {}) });
        if (settled && typeof settled.then === 'function') void settled.catch(fail);
      } catch {
        fail();
      }
    },
  };
}

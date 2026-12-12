import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type {
  ClusterMeshNamespace,
  ClusterMeshNamespaceUpgrade,
  VerifiedInvocationContextPort,
} from '@sentropic/contracts';
import type { InvocationReceiptPort } from '@sentropic/events';
import type { ClusterMeshHonoNamespaceModule, ClusterMeshUpgradeSocket } from './plugin.js';
import { createNamespaceRegistry } from '../runtime/namespace-registry.js';

export interface ClusterMeshUpgradeBridgeOptions {
  readonly namespaces: readonly ClusterMeshHonoNamespaceModule[];
  readonly mounts?: Partial<Record<ClusterMeshNamespace, string>>;
  /** The same account ports the HTTP routers receive: one instance, one context. */
  readonly context: VerifiedInvocationContextPort;
  readonly receipts: InvocationReceiptPort;
  /** `false` while the instance drains: every upgrade is refused with 503. */
  readonly accept?: () => boolean;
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

// The plugin mount maps a namespace to its public prefix. Upgrade paths are
// declared namespace-relative, so the same mount map resolves their public path.
function publicPrefix(mount: string | undefined): string {
  if (mount === undefined || mount === '/') return '';
  return mount.endsWith('/') ? mount.slice(0, -1) : mount;
}

/**
 * Routes Node `upgrade` events to the enabled namespaces that declare an
 * upgrade surface. The mesh owns path resolution, refusal and drain; each
 * namespace owns its protocol inside `handle`. A disabled namespace declares
 * nothing, so no path is mounted for it.
 */
export function createClusterMeshUpgradeBridge(options: ClusterMeshUpgradeBridgeOptions): ClusterMeshUpgradeBridge {
  const log = options.log ?? (() => undefined);
  const registry = createNamespaceRegistry(options.namespaces);
  const routes = new Map<string, Route>();
  for (const module of registry.enabled()) {
    const upgrade = module.createUpgrade?.({ context: options.context, receipts: options.receipts });
    if (!upgrade) continue;
    const prefix = publicPrefix(options.mounts?.[module.namespace]);
    for (const declared of upgrade.paths) {
      const publicPath = `${prefix}${declared}`;
      if (routes.has(publicPath)) throw new Error(`Duplicate Cluster Mesh upgrade path: ${publicPath}`);
      routes.set(publicPath, { upgrade, declared });
    }
  }

  return {
    paths: [...routes.keys()].sort(),
    handle(request, socket, head) {
      if (options.accept && !options.accept()) {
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
        }, { request, socket, head });
        if (settled && typeof settled.then === 'function') void settled.catch(fail);
      } catch {
        fail();
      }
    },
  };
}

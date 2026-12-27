import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getRequestListener } from '@hono/node-server';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import { createClusterMeshUpgradeBridge } from '#cluster-mesh/upgrade-bridge';
import type { BrokerAudit } from '../audit/broker.ts';
import { remoteMounts } from '../ports/remote.ts';
import { createRemoteFeatureModule, dedicatedOriginClaims } from './feature.ts';
import { createRemoteNodeHandler } from './mesh.ts';
import type { RemoteInvocationReceipt, RemoteRoot, RemoteSharedAuthority } from './mesh.ts';
import { createRemoteMeshUpgrade } from './mesh-upgrade.ts';
import type { MeshTrunkDial, RemoteMeshUpgrade } from './mesh-upgrade.ts';

/** Public listener serving the shell, auth routes, kill switch, and WS upgrades. */
export const publicPort = 8080;

/** Private listener serving health probes only; never exposed through ingress. */
export const healthPort = 9090;

export interface RemoteMeshHostOptions {
  readonly app: RemoteRoot;
  readonly pending?: () => boolean;
  readonly sessionUnverified?: (request: Request) => Promise<boolean>;
  readonly audit: BrokerAudit;
  readonly origin: string;
  readonly cookieName: string;
  readonly meshId: string;
  readonly tenantId: string;
  readonly trunk: { readonly dial: MeshTrunkDial };
  /** Health probes answer for their path on the private listener and return `undefined` otherwise. */
  readonly health: (request: Request) => Promise<Response | undefined>;
  /** Optional bind address; defaults to `0.0.0.0`. */
  readonly host?: string;
  readonly log?: (message: string) => void;
}

export interface RemoteMeshHost {
  /** Adapter passed to `createRemoteServer({ browser: host.browserPort })`. */
  readonly browserPort: RemoteMeshUpgrade['browserPort'];
  /** Invocations the mesh admitted or refused, HTTP and upgrades alike. */
  admissions(): { readonly accepted: number; readonly refused: number };
  listenPublic(port?: number): Promise<number>;
  listenHealth(port?: number): Promise<number>;
  stopAccepting(): void;
  closeBrowsers(code?: number): void;
  close(): Promise<void>;
}

function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

// The authority of an origin that carries Remote alone. It identifies the host
// itself, never a person. Remote's root verifies the session before serving
// shell HTML and redirects signed-out visitors to the identity provider.
// Receipts stay in process. They attest admission, not effects (those go to the
// durable broker audit), and a durable port here would answer 503 to the kill
// switch during the very outage it must survive.
function dedicatedAuthority(options: RemoteMeshHostOptions) {
  const counts = { accepted: 0, refused: 0 };
  const ports: Pick<RemoteSharedAuthority, 'context' | 'receipts'> = {
    context: {
      verify: async (invocation) => ({
        invocationId: invocation.invocationId,
        correlationId: invocation.correlationId,
        generationId: invocation.generationId,
        principal: { principalId: options.origin, kind: 'workload', verifierId: 'remote-dedicated-origin' },
        workspace: { bindingId: options.meshId, workspaceId: options.tenantId, revision: '1' },
        scopes: ['remote.ingress'],
        policyRevision: 'remote-dedicated-origin-v1',
        issuedAt: new Date().toISOString(),
      }),
    },
    receipts: {
      append: async (receipt) => { counts[(receipt as RemoteInvocationReceipt).decision] += 1; },
    },
  };
  return { ports, admissions: () => ({ ...counts }) };
}

/**
 * Hosts Remote on its dedicated origin: one Cluster Mesh runtime generation per
 * process, the registered Remote feature mounted at the origin root through the
 * mesh plugin, and both WebSocket paths through the mesh upgrade bridge. The
 * health listener stays outside the mesh, on its private port.
 */
export function createRemoteMeshHost(options: RemoteMeshHostOptions): RemoteMeshHost {
  const bindAddress = options.host ?? '0.0.0.0';
  const servers: Server[] = [];
  const drain = new AbortController();
  let closing: Promise<void> | undefined;

  const { ports, admissions } = dedicatedAuthority(options);
  const runtime = createClusterMeshRuntime({
    generationId: `remote-${randomUUID()}`,
    config: { capacity: { poolSize: 1 } },
    ...ports,
    registration: {
      authorize: async () => { throw new Error('The dedicated Remote origin registers no cluster session'); },
    },
  });
  const { generationId } = runtime.generation;
  const upgrades = createRemoteMeshUpgrade(options);
  const namespaces = [createRemoteFeatureModule({
    enabled: true,
    generationId,
    claims: dedicatedOriginClaims,
    createHandler: () => createRemoteNodeHandler(options.app, { origin: options.origin }),
    createUpgrade: () => upgrades.upgrade,
  })];
  const { mounts } = remoteMounts.clusterMesh;
  const publicListener = getRequestListener(createClusterMeshPlugin({ runtime, namespaces, mounts }).fetch);
  const bridge = createClusterMeshUpgradeBridge({
    namespaces,
    mounts,
    context: runtime.context,
    receipts: runtime.receiptPort,
    generationId,
    signal: drain.signal,
    log: options.log,
  });
  const healthListener = getRequestListener(async (request) => {
    const response = await options.health(request).catch(() => undefined);
    return response ?? new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  });

  return {
    browserPort: upgrades.browserPort,
    admissions,

    listenPublic(port = publicPort) {
      const server = createServer((request, response) => {
        if (drain.signal.aborted) {
          response.writeHead(503, { 'cache-control': 'no-store' }).end();
          return;
        }
        void publicListener(request, response);
      });
      server.on('upgrade', bridge.handle);
      servers.push(server);
      return listen(server, port, bindAddress);
    },

    listenHealth(port = healthPort) {
      const server = createServer(healthListener);
      servers.push(server);
      return listen(server, port, bindAddress);
    },

    stopAccepting() { drain.abort(); },

    closeBrowsers: (code) => { upgrades.closeBrowsers(code); },

    close() {
      closing ??= (async () => {
        drain.abort();
        await upgrades.close();
        await Promise.all(servers.map((server) => new Promise<void>((resolve) => {
          server.close(() => { resolve(); });
          server.closeAllConnections();
        })));
      })();
      return closing;
    },
  };
}

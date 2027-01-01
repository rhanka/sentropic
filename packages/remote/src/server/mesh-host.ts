import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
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

export type RemoteMeshRuntime = ReturnType<typeof createClusterMeshRuntime>;

export interface RemoteMeshHostOptions {
  readonly app: RemoteRoot;
  readonly active?: () => boolean;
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
  finishControls(): Promise<void> | undefined;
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
export function dedicatedAuthority(options: Pick<RemoteMeshHostOptions, 'origin' | 'meshId' | 'tenantId'>) {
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

function dedicatedRuntime(options: RemoteMeshHostOptions) {
  const { ports, admissions } = dedicatedAuthority(options);
  const runtime = createClusterMeshRuntime({
    generationId: `remote-${randomUUID()}`,
    config: { capacity: { poolSize: 1 } },
    ...ports,
    registration: {
      authorize: async () => { throw new Error('The dedicated Remote origin registers no cluster session'); },
    },
  });
  return { runtime, admissions };
}

/** Give cooperative requests time to finish without pinning the generation. */
async function settle(active: Set<Promise<unknown>>, ms: number) {
  if (!active.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([Promise.allSettled(active), new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export function createRemoteBinding(options: RemoteMeshHostOptions, runtime: RemoteMeshRuntime) {
  const drain = new AbortController();
  const emergency = new AbortController();
  const active = new Set<Promise<unknown>>();
  const controls = new Set<Promise<unknown>>();
  const upgrades = createRemoteMeshUpgrade({ ...options, drain: drain.signal });
  const handler = createRemoteNodeHandler(options.app, { origin: options.origin, drain: drain.signal });
  const control = createRemoteNodeHandler(options.app, { origin: options.origin, drain: emergency.signal });
  function isControl(req: IncomingMessage) {
    const path = req.url?.split('?')[0];
    return req.method === 'POST' && (path === '/api/v1/kill' || path === '/auth/logout');
  }
  const module = createRemoteFeatureModule({
    enabled: true,
    generationId: runtime.generation.generationId,
    drain: drain.signal,
    active: options.active,
    claims: dedicatedOriginClaims,
    // Reserve before admission yields. Drain cancels pending admissions, but
    // an accepted request keeps the same reservation through response flush.
    beginRequest(req) {
      if (!isControl(req)) return;
      let finish!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      controls.add(done);
      return () => { controls.delete(done); finish(); };
    },
    createHandler: () => async (req, res) => {
      if (isControl(req)) return control(req, res);
      const work = handler(req, res);
      active.add(work);
      try { await work; } finally { active.delete(work); }
    },
    createUpgrade: () => upgrades.upgrade,
  });
  let closing: Promise<void> | undefined;
  let finishing: Promise<void> | undefined;
  function stopAccepting() {
    if (drain.signal.aborted) return;
    drain.abort();
    // Kill has a 1.9 s budget. Allow its response to flush before closing the listener.
    if (controls.size) finishing = settle(controls, 2_000).finally(() => emergency.abort());
  }
  return {
    module, signal: drain.signal,
    browserPort: upgrades.browserPort,
    stopAccepting,
    finishControls: () => finishing,
    async probe(request: Request) {
      if (drain.signal.aborted) return new Response(null, { status: 503 });
      const work = options.health(request);
      active.add(work);
      try { return await work; } finally { active.delete(work); }
    },
    closeBrowsers: (code?: number) => { upgrades.closeBrowsers(code); },
    close(closeListeners?: () => Promise<void>) {
      stopAccepting();
      return closing ??= (async () => {
        if (finishing) await finishing;
        await upgrades.close();
        await closeListeners?.();
        await settle(active, 500);
      })();
    },
  };
}

/** Only the standalone deployment owns listeners. */
export function createRemoteMeshHost(options: RemoteMeshHostOptions): RemoteMeshHost {
  const { runtime, admissions } = dedicatedRuntime(options);
  const binding = createRemoteBinding(options, runtime);
  try {
    return standaloneListeners(options, runtime, binding, admissions);
  } catch (error) {
    void binding.close().catch(() => undefined);
    throw error;
  }
}

function standaloneListeners(
  options: RemoteMeshHostOptions,
  runtime: RemoteMeshRuntime,
  binding: ReturnType<typeof createRemoteBinding>,
  admissions: RemoteMeshHost['admissions'],
): RemoteMeshHost {
  const namespaces = [binding.module];
  const mounts = Object.freeze({ ...remoteMounts.clusterMesh.mounts });
  const listenerOptions = {
    overrideGlobalObjects: false,
    errorHandler: () => new Response(null, { status: 500 }),
  };
  const plugin = createClusterMeshPlugin({ runtime, namespaces, mounts });
  plugin.onError(() => new Response(null, { status: 500 }));
  const publicListener = getRequestListener(plugin.fetch, listenerOptions);
  const bridge = createClusterMeshUpgradeBridge({
    namespaces,
    mounts,
    context: runtime.context,
    receipts: runtime.receiptPort,
    generationId: runtime.generation.generationId,
    signal: binding.signal,
    log: options.log,
  });
  const healthListener = getRequestListener(async (request) => {
    const response = await binding.probe(request).catch(() => undefined);
    return response ?? new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }, listenerOptions);
  const bindAddress = options.host ?? '0.0.0.0';
  const servers: Server[] = [];
  return {
    browserPort: binding.browserPort,
    stopAccepting: binding.stopAccepting,
    finishControls: binding.finishControls,
    closeBrowsers: binding.closeBrowsers,
    admissions,
    listenPublic(port = publicPort) {
      const server = createServer(publicListener);
      server.on('upgrade', bridge.handle);
      servers.push(server);
      return listen(server, port, bindAddress);
    },

    listenHealth(port = healthPort) {
      const server = createServer(healthListener);
      servers.push(server);
      return listen(server, port, bindAddress);
    },

    close() {
      return binding.close(async () => {
        await Promise.all(servers.map((server) => new Promise<void>((resolve) => {
          server.close(() => { resolve(); });
          server.closeAllConnections();
        })));
      });
    },
  };
}

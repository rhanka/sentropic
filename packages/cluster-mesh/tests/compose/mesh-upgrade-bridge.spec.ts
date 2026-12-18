import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { createRemoteNamespaceModule } from '../../src/compose/remote.js';
import { createClusterMeshPlugin } from '../../src/hono/plugin.js';
import { createClusterMeshUpgradeBridge } from '../../src/hono/upgrade-bridge.js';
import { REMOTE_MOUNT_MAP_V1 } from '../../src/remote/assembly-contract.js';
import type { ClusterMeshHonoNamespaceModule, ClusterMeshUpgradeSocket } from '../../src/hono/plugin.js';
import { createClusterMeshRuntime } from '../../src/runtime/generation.js';
import { NamespaceRegistrationError } from '../../src/runtime/namespace-registry.js';

const context = { async verify() { throw new Error('not invoked'); } };
const receipts = { append: vi.fn(async () => undefined) };

function fakeSocket() {
  const written: string[] = [];
  const state = { ended: false, destroyed: false };
  const socket = Object.assign(new EventEmitter(), {
    write(chunk: unknown) { written.push(String(chunk)); return true; },
    end(chunk?: unknown) {
      if (chunk !== undefined) written.push(String(chunk));
      state.ended = true;
      return socket;
    },
    destroy() { state.destroyed = true; return socket; },
  });
  return { socket: socket as unknown as Duplex, written, state };
}

function fakeRequest(url: string, headers: Record<string, string> = {}): IncomingMessage {
  return { method: 'GET', url, headers } as unknown as IncomingMessage;
}

const remoteModule = (
  handle: (route: string, path: string) => void = () => undefined,
  enabled = true,
): ClusterMeshHonoNamespaceModule => createRemoteNamespaceModule({
  enabled,
  createRouter: () => ({ fetch: async () => new Response(null) }) as never,
  createUpgrade: () => ({
    paths: [REMOTE_MOUNT_MAP_V1.browserUpgradePath, REMOTE_MOUNT_MAP_V1.trunkUpgradePath],
    handle: (request) => handle(request.route, request.path),
  }),
});

const rootMounts = { [REMOTE_MOUNT_MAP_V1.pluginNamespace]: REMOTE_MOUNT_MAP_V1.pluginMount } as const;

const httpRuntime = () => createClusterMeshRuntime({
  generationId: 'mount-parity',
  config: { capacity: { poolSize: 1 } },
  context,
  registration: { async authorize() { return { ok: false, reason: 'missing_registration' } as const; } },
  receipts,
});

/** A namespace answering one HTTP route and declaring both upgrade paths. */
const servedModule = (): ClusterMeshHonoNamespaceModule => createRemoteNamespaceModule({
  enabled: true,
  createRouter: () => new Hono().get('/healthz', (c) => c.text('ok')),
  createUpgrade: () => ({
    paths: [REMOTE_MOUNT_MAP_V1.browserUpgradePath, REMOTE_MOUNT_MAP_V1.trunkUpgradePath],
    handle: () => undefined,
  }),
});

describe('cluster mesh upgrade bridge', () => {
  it('should route the remote websocket and trunk paths through the namespace mount', () => {
    const seen: string[] = [];
    const bridge = createClusterMeshUpgradeBridge({
      namespaces: [remoteModule((route, path) => seen.push(`${route} ${path}`))],
      mounts: rootMounts,
      context,
      receipts,
    });
    expect(bridge.paths).toEqual(['/trunk/v1', '/ws/v1']);
    const ws = fakeSocket();
    bridge.handle(fakeRequest('/ws/v1?previousConnectionId=c-1', { upgrade: 'websocket' }), ws.socket, Buffer.alloc(0));
    const trunk = fakeSocket();
    bridge.handle(fakeRequest('/trunk/v1', { upgrade: 'websocket' }), trunk.socket, Buffer.alloc(0));
    expect(seen).toEqual(['/ws/v1 /ws/v1', '/trunk/v1 /trunk/v1']);
    expect(ws.state.ended).toBe(false);
    expect(trunk.state.ended).toBe(false);
  });

  it('should prefix the declared paths with the namespace mount', () => {
    const seen: string[] = [];
    const bridge = createClusterMeshUpgradeBridge({
      namespaces: [remoteModule((route, path) => seen.push(`${route} ${path}`))],
      mounts: { '/apps': '/remote' },
      context,
      receipts,
    });
    expect(bridge.paths).toEqual(['/remote/trunk/v1', '/remote/ws/v1']);
    bridge.handle(fakeRequest('/remote/ws/v1'), fakeSocket().socket, Buffer.alloc(0));
    expect(seen).toEqual(['/ws/v1 /remote/ws/v1']);
  });

  it('should refuse an unknown upgrade path with 404 and end the socket', () => {
    const bridge = createClusterMeshUpgradeBridge({
      namespaces: [remoteModule()],
      mounts: rootMounts,
      context,
      receipts,
    });
    const unknown = fakeSocket();
    bridge.handle(fakeRequest('/nope'), unknown.socket, Buffer.alloc(0));
    expect(unknown.written[0]).toContain('404 Not Found');
    expect(unknown.state.ended).toBe(true);
  });

  it('should refuse every upgrade with 503 while the instance drains', () => {
    const seen: string[] = [];
    const bridge = createClusterMeshUpgradeBridge({
      namespaces: [remoteModule((route) => seen.push(route))],
      mounts: rootMounts,
      context,
      receipts,
      accept: () => false,
    });
    const draining = fakeSocket();
    bridge.handle(fakeRequest('/trunk/v1'), draining.socket, Buffer.alloc(0));
    expect(draining.written[0]).toContain('503 Service Unavailable');
    expect(seen).toEqual([]);
  });

  // Admission is asynchronous on the namespace side: the bridge hands over what
  // a pending admission needs to notice a drain that starts after the dispatch.
  it('should hand the drain signal and the live accepting state to the namespace', () => {
    const drain = new AbortController();
    let accepting = true;
    const handed: ClusterMeshUpgradeSocket[] = [];
    const module = createRemoteNamespaceModule({
      enabled: true,
      createRouter: () => new Hono(),
      createUpgrade: () => ({
        paths: [REMOTE_MOUNT_MAP_V1.trunkUpgradePath],
        handle: (_request, socket) => { handed.push(socket); },
      }),
    });
    const bridge = createClusterMeshUpgradeBridge({
      namespaces: [module], mounts: rootMounts, context, receipts, accept: () => accepting, signal: drain.signal,
    });
    bridge.handle(fakeRequest('/trunk/v1'), fakeSocket().socket, Buffer.alloc(0));
    expect(handed).toHaveLength(1);
    expect(handed[0].signal).toBe(drain.signal);
    expect(handed[0].accepting?.()).toBe(true);
    accepting = false;
    expect(handed[0].accepting?.()).toBe(false);
    accepting = true;
    drain.abort();
    expect(handed[0].accepting?.()).toBe(false);
    const late = fakeSocket();
    bridge.handle(fakeRequest('/trunk/v1'), late.socket, Buffer.alloc(0));
    expect(late.written[0]).toContain('503 Service Unavailable');
    expect(handed).toHaveLength(1);
  });

  // Node detaches its own listeners before `'upgrade'`, so an unhandled socket
  // error would otherwise end the whole mesh process.
  it('should own the socket errors of a routed and of a refused upgrade', () => {
    const bridge = createClusterMeshUpgradeBridge({ namespaces: [remoteModule()], mounts: rootMounts, context, receipts });
    for (const path of ['/trunk/v1', '/nope']) {
      const { socket } = fakeSocket();
      bridge.handle(fakeRequest(path), socket, Buffer.alloc(0));
      expect(() => socket.emit('error', new Error('ECONNRESET'))).not.toThrow();
    }
  });

  it('should expose no paths and refuse every remote upgrade when the feature is disabled', () => {
    const bridge = createClusterMeshUpgradeBridge({
      namespaces: [remoteModule(() => undefined, false)],
      mounts: rootMounts,
      context,
      receipts,
    });
    expect(bridge.paths).toEqual([]);
    const refused = fakeSocket();
    bridge.handle(fakeRequest('/ws/v1'), refused.socket, Buffer.alloc(0));
    expect(refused.written[0]).toContain('404 Not Found');
    expect(refused.state.ended).toBe(true);
  });

  it('should close the socket and report a namespace handler failure', () => {
    const log = vi.fn();
    const bridge = createClusterMeshUpgradeBridge({
      namespaces: [remoteModule(() => { throw new Error('bridge-failed'); })],
      mounts: rootMounts,
      context,
      receipts,
      log,
    });
    const failing = fakeSocket();
    expect(() => bridge.handle(fakeRequest('/ws/v1'), failing.socket, Buffer.alloc(0))).not.toThrow();
    expect(failing.state.destroyed).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('/ws/v1'));
    expect(log).toHaveBeenCalledWith(expect.not.stringContaining('bridge-failed'));
  });

  it('should keep one bridge per feature and refuse duplicate namespaces', () => {
    const neighbour: ClusterMeshHonoNamespaceModule = { namespace: '/catalog', enabled: true, createRouter: () => new Hono() };
    expect(() => createClusterMeshUpgradeBridge({
      namespaces: [remoteModule(), remoteModule()],
      mounts: rootMounts,
      context,
      receipts,
    })).toThrow(NamespaceRegistrationError);
    const bridge = createClusterMeshUpgradeBridge({
      namespaces: [neighbour, remoteModule()],
      mounts: { '/catalog': '/', '/apps': '/' },
      context,
      receipts,
    });
    expect(bridge.paths).toEqual(['/trunk/v1', '/ws/v1']);
  });

  // B1: one namespace, one public mount. The HTTP plugin and the upgrade
  // bridge must resolve it through the same function, so a client that finds a
  // route on one seam finds the matching upgrade on the other.
  it('should resolve http mounts and upgrade mounts through the same function', async () => {
    const declared = [REMOTE_MOUNT_MAP_V1.browserUpgradePath, REMOTE_MOUNT_MAP_V1.trunkUpgradePath];
    const upgradesUnder = (prefix: string) => declared.map((path) => `${prefix}${path}`).sort();
    const cases = [
      { name: 'namespace prefix', mounts: undefined, http: '/apps/healthz', upgrades: upgradesUnder('/apps') },
      { name: 'root override', mounts: { '/apps': '/' } as const, http: '/healthz', upgrades: upgradesUnder('') },
      { name: 'path override', mounts: { '/apps': '/remote' } as const, http: '/remote/healthz', upgrades: upgradesUnder('/remote') },
    ];
    for (const mountCase of cases) {
      const mountOptions = mountCase.mounts === undefined ? {} : { mounts: mountCase.mounts };
      const plugin = createClusterMeshPlugin({ runtime: httpRuntime(), namespaces: [servedModule()], ...mountOptions });
      expect((await plugin.request(mountCase.http)).status, `${mountCase.name}: http mount`).toBe(200);
      const bridge = createClusterMeshUpgradeBridge({
        namespaces: [servedModule()], context, receipts, ...mountOptions,
      });
      expect(bridge.paths, `${mountCase.name}: upgrade mounts`).toEqual(mountCase.upgrades);
    }
  });
});

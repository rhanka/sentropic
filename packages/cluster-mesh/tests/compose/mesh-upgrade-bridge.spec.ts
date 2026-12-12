import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createPagesNamespaceModule } from '../../src/compose/pages.js';
import { createRemoteNamespaceModule } from '../../src/compose/remote.js';
import { createClusterMeshUpgradeBridge } from '../../src/hono/upgrade-bridge.js';
import { REMOTE_MOUNT_MAP_V1 } from '../../src/remote/assembly-contract.js';
import type { ClusterMeshHonoNamespaceModule } from '../../src/hono/plugin.js';
import { NamespaceRegistrationError } from '../../src/runtime/namespace-registry.js';

const context = { async verify() { throw new Error('not invoked'); } };
const receipts = { append: vi.fn(async () => undefined) };

function fakeSocket() {
  const written: string[] = [];
  const state = { ended: false, destroyed: false };
  const socket = {
    write(chunk: unknown) { written.push(String(chunk)); return true; },
    end(chunk?: unknown) {
      if (chunk !== undefined) written.push(String(chunk));
      state.ended = true;
      return socket;
    },
    destroy() { state.destroyed = true; return socket; },
  };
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
    const pages = createPagesNamespaceModule({ enabled: true, createRouter: () => ({ fetch: async () => new Response(null) }) as never });
    expect(() => createClusterMeshUpgradeBridge({
      namespaces: [remoteModule(), remoteModule()],
      mounts: rootMounts,
      context,
      receipts,
    })).toThrow(NamespaceRegistrationError);
    const bridge = createClusterMeshUpgradeBridge({
      namespaces: [pages, remoteModule()],
      mounts: { '/pages': '/', '/apps': '/' },
      context,
      receipts,
    });
    expect(bridge.paths).toEqual(['/trunk/v1', '/ws/v1']);
  });
});

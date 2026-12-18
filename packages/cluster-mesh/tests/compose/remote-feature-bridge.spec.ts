import { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createClusterMeshPlugin } from '../../src/hono/plugin.js';
import { createClusterMeshUpgradeBridge } from '../../src/hono/upgrade-bridge.js';
import { createClusterMeshRuntime } from '../../src/runtime/generation.js';
import { REMOTE_MOUNT_MAP_V1 } from '../../src/remote/assembly-contract.js';
// The real remote feature, reached through the workspace link the disposable
// workspace creates for every `packages/*` member. B6: the bridge must route to
// the REGISTERED feature, not to a hand-dispatched upgrade surface.
import { createRemoteFeatureModule } from '@sentropic/remote/src/server/feature.ts';

// The fixture authority derives its verified context from the invocation it
// was handed (identity echoed), as a real account verifier does.
const sharedAuthority = () => {
  const ports = {
    context: {
      verify: vi.fn(async (input: { invocationId: string; correlationId: string; generationId: string }) => ({
        invocationId: input.invocationId,
        correlationId: input.correlationId,
        generationId: input.generationId,
        principal: { principalId: 'owner-sub', kind: 'human' as const, verifierId: 'auth-hono' },
        workspace: { bindingId: 'binding-1', workspaceId: 'workspace-1', revision: '1' },
        scopes: ['remote.control'],
        policyRevision: 'policy-1',
        issuedAt: '2026-01-01T00:00:00.000Z',
      })),
    },
    receipts: { append: vi.fn(async () => undefined) },
  };
  return ports;
};

function fakeSocket() {
  const written: string[] = [];
  const state = { destroyed: false };
  const socket = Object.assign(new EventEmitter(), {
    write(chunk: unknown) { written.push(String(chunk)); return true; },
    end(chunk?: unknown) { if (chunk !== undefined) written.push(String(chunk)); return socket; },
    destroy() { state.destroyed = true; return socket; },
  });
  return { socket: socket as unknown as Duplex, written, state };
}

/** The registered remote feature: real namespace, real claims, injected protocol. */
function remoteFeature(onHandle: (route: string, path: string) => void) {
  const received: { authority?: unknown } = {};
  const module = createRemoteFeatureModule({
    enabled: true,
    createHandler: () => ({ fetch: async () => new Response(null) }),
    createUpgrade: (authority) => {
      received.authority = authority;
      return {
        paths: [REMOTE_MOUNT_MAP_V1.browserUpgradePath, REMOTE_MOUNT_MAP_V1.trunkUpgradePath],
        handle: (request) => onHandle(request.route, request.path),
      };
    },
  });
  return { module, received };
}

describe('the mesh upgrade bridge routes to the registered remote feature', () => {
  it('resolves the feature upgrade paths through the same mount as the HTTP plugin', () => {
    const authority = sharedAuthority();
    const { module } = remoteFeature(() => undefined);
    const rooted = createClusterMeshUpgradeBridge({ namespaces: [module], mounts: { '/apps': '/' }, generationId: 'remote-feature-bridge', ...authority });
    expect(rooted.paths).toEqual([REMOTE_MOUNT_MAP_V1.trunkUpgradePath, REMOTE_MOUNT_MAP_V1.browserUpgradePath].sort());
    const prefixed = createClusterMeshUpgradeBridge({ namespaces: [module], generationId: 'remote-feature-bridge', ...authority });
    expect(prefixed.paths).toEqual([
      `/apps${REMOTE_MOUNT_MAP_V1.browserUpgradePath}`,
      `/apps${REMOTE_MOUNT_MAP_V1.trunkUpgradePath}`,
    ].sort());
  });

  it('hands the shared account ports to the registered feature and routes its declared paths', async () => {
    const authority = sharedAuthority();
    const seen: string[] = [];
    const { module, received } = remoteFeature((route, path) => seen.push(`${route} ${path}`));
    const bridge = createClusterMeshUpgradeBridge({ namespaces: [module], mounts: { '/apps': '/' }, generationId: 'remote-feature-bridge', ...authority });
    for (const path of bridge.paths) {
      const { socket } = fakeSocket();
      bridge.handle({ method: 'GET', url: `${path}?previousConnectionId=c-1`, headers: {} } as never, socket, Buffer.alloc(0));
    }
    // Admission through the shared authority is asynchronous: the feature
    // routes each upgrade only once its invocation is verified and receipted.
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(authority.context.verify).toHaveBeenCalledTimes(2);
    expect(authority.receipts.append).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([
      `${REMOTE_MOUNT_MAP_V1.trunkUpgradePath} ${REMOTE_MOUNT_MAP_V1.trunkUpgradePath}`,
      `${REMOTE_MOUNT_MAP_V1.browserUpgradePath} ${REMOTE_MOUNT_MAP_V1.browserUpgradePath}`,
    ]);
    // The feature's upgrade factory received the mesh ports themselves.
    expect((received.authority as { context: unknown }).context).toBe(authority.context);
    expect((received.authority as { receipts: unknown }).receipts).toBe(authority.receipts);
  });

  it('refuses undeclared paths and drains without touching the feature', () => {
    const authority = sharedAuthority();
    let handled = 0;
    const { module } = remoteFeature(() => { handled += 1; });
    const open = createClusterMeshUpgradeBridge({ namespaces: [module], mounts: { '/apps': '/' }, generationId: 'remote-feature-bridge', ...authority });
    const unknown = fakeSocket();
    open.handle({ method: 'GET', url: '/apps/nope', headers: {} } as never, unknown.socket, Buffer.alloc(0));
    expect(unknown.written.join('')).toContain('404');
    const draining = createClusterMeshUpgradeBridge({
      namespaces: [module],
      mounts: { '/apps': '/' },
      accept: () => false,
      generationId: 'remote-feature-bridge',
      ...authority,
    });
    const refused = fakeSocket();
    draining.handle({ method: 'GET', url: '/ws/v1', headers: {} } as never, refused.socket, Buffer.alloc(0));
    expect(refused.written.join('')).toContain('503');
    expect(handled).toBe(0);
  });

  it('mounts nothing when the registered feature is disabled', () => {
    const authority = sharedAuthority();
    const disabled = createRemoteFeatureModule({
      enabled: false,
      createHandler: () => ({ fetch: async () => new Response(null) }),
      createUpgrade: () => ({ paths: [], handle: () => undefined }),
    });
    const bridge = createClusterMeshUpgradeBridge({ namespaces: [disabled], mounts: { '/apps': '/' }, ...authority });
    expect(bridge.paths).toEqual([]);
    const { socket, written } = fakeSocket();
    bridge.handle({ method: 'GET', url: '/ws/v1', headers: {} } as never, socket, Buffer.alloc(0));
    expect(written.join('')).toContain('404');
  });

  it('rejects two different runtime generations sharing the same port objects', () => {
    const authority = sharedAuthority();
    const { module } = remoteFeature(() => undefined);
    const makeRuntime = (generationId: string) => createClusterMeshRuntime({
      generationId,
      config: { capacity: { poolSize: 1 } },
      context: authority.context,
      registration: { authorize: async () => ({ ok: false, reason: 'missing_registration' }) },
      receipts: authority.receipts,
    });
    createClusterMeshPlugin({ runtime: makeRuntime('generation-1'), namespaces: [module], mounts: { '/apps': '/' } });
    expect(() =>
      createClusterMeshPlugin({ runtime: makeRuntime('generation-2'), namespaces: [module], mounts: { '/apps': '/' } }),
    ).toThrow(/single runtime/);
  });
});

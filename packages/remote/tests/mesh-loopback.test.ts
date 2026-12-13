import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import { BrokerAudit } from '../src/audit/broker.ts';
import { createRemoteFeatureModule } from '../src/server/feature.ts';
import { createRemoteNodeHandler } from '../src/server/mesh.ts';
import { createRemoteMeshUpgrade, type BrowserSocket } from '../src/server/mesh-upgrade.ts';
// B6 (round 2): the REAL `createClusterMeshUpgradeBridge` from the workspace
// cluster-mesh sources, driving the registered remote feature and its real
// `createRemoteMeshUpgrade` protocol over actual loopback sockets. Nothing
// in this chain is mocked: bridge, feature, authority runtime and both WS
// protocols are the production implementations, and the authority is the
// real `createClusterMeshRuntime`. The package Makefile copies the bridge
// closure (upgrade-bridge, mounts, namespace-registry) from the sibling
// cluster-mesh sources into `.cm/` with `.js` specifiers rewritten to `.ts`
// for Node's type stripping; the bytes are otherwise verbatim.
import { createClusterMeshUpgradeBridge } from '../.cm/hono/upgrade-bridge.ts';

const origin = 'https://preprod.remote.sent-tech.ca';
const cookieName = '__Host-remote_session';
const refused = (what: string) => async (): Promise<never> => { throw new Error(`${what} refused`); };

interface LoopbackSeen {
  browserAdmissions: number;
  browserSocket?: BrowserSocket;
  browserRecords: unknown[];
  browserDisconnects: number;
  trunkDials: number;
  trunkTransport?: { write(bytes: Uint8Array): boolean };
  trunkReceived: number[];
  trunkClosed: boolean;
  receipts: Record<string, unknown>[];
}

async function loopbackStack(
  t: { after: (fn: () => void) => void },
  flags: { receiptFails: boolean },
): Promise<{ port: number; seen: LoopbackSeen }> {
  const seen: LoopbackSeen = {
    browserAdmissions: 0,
    browserRecords: [],
    browserDisconnects: 0,
    trunkDials: 0,
    trunkReceived: [],
    trunkClosed: false,
    receipts: [],
  };
  // The real runtime: one account authority (deriving verifier) and one
  // receipts port shared by the HTTP plugin and the upgrade bridge alike.
  const runtime = createClusterMeshRuntime({
    generationId: 'remote-mesh-loopback',
    config: { capacity: { poolSize: 1 } },
    context: {
      verify: async (input) => ({
        invocationId: input.invocationId,
        correlationId: input.correlationId,
        generationId: 'generation-verified',
        principal: { principalId: 'owner-sub', kind: 'human' as const, verifierId: 'auth-hono' },
        workspace: { bindingId: 'binding-1', workspaceId: 'workspace-1', revision: '1' },
        scopes: ['remote.control'],
        policyRevision: 'policy-1',
        issuedAt: '2026-01-01T00:00:00.000Z',
      }),
    },
    registration: { authorize: refused('cluster registration') },
    receipts: {
      append: async (receipt) => {
        if (flags.receiptFails) throw new Error('loopback receipt port unavailable');
        seen.receipts.push(receipt as Record<string, unknown>);
      },
    },
  });
  const upgrade = createRemoteMeshUpgrade({
    origin,
    cookieName,
    audit: new BrokerAudit({ log: () => undefined, metric: () => undefined, audit: { isReady: () => true, append: async () => undefined } }),
    trunk: {
      dial(_request, transport) {
        seen.trunkDials += 1;
        seen.trunkTransport = transport;
        transport.onMessage((bytes) => { seen.trunkReceived.push(...bytes); });
        transport.onClose(() => { seen.trunkClosed = true; });
        return {
          attachment: undefined as never,
          socket: { write: (bytes: Uint8Array) => transport.write(bytes), flush: () => transport.flush(), close: () => transport.close() },
          trunkId: 'trunk-loopback',
        };
      },
    },
  });
  upgrade.browserPort.install('/ws/v1', async (_request, socket) => {
    seen.browserAdmissions += 1;
    seen.browserSocket = socket;
    return {
      connectionId: 'connection-loopback',
      receive: (record) => { seen.browserRecords.push(record); },
      disconnect: () => { seen.browserDisconnects += 1; },
    };
  });
  const feature = createRemoteFeatureModule({
    enabled: true,
    claims: ['/enrolment/v1'],
    createHandler: () => createRemoteNodeHandler(new Hono()
      .get('/enrolment/v1/start', (c) => c.json({ route: 'enrolment-start' }))),
    createUpgrade: () => upgrade.upgrade,
  });
  const plugin = createClusterMeshPlugin({ runtime, namespaces: [feature], mounts: { '/apps': '/' } });
  const bridge = createClusterMeshUpgradeBridge({
    namespaces: [feature],
    mounts: { '/apps': '/' },
    context: runtime.context,
    receipts: runtime.receiptPort,
  });
  const server: Server = createServer(getRequestListener(plugin.fetch));
  server.on('upgrade', bridge.handle);
  t.after(() => { void upgrade.close(); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { port: (server.address() as { port: number }).port, seen };
}

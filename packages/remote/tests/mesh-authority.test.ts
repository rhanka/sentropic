import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import { createRemoteFeatureModule } from '../src/server/feature.ts';
import { createRemoteNodeHandler } from '../src/server/mesh.ts';

// B5: the remote feature is one namespace on a shared mesh instance, so every
// request it serves is admitted by the SAME account authority as Pages: the
// mesh-provided context verifies the invocation and the mesh-provided receipts
// port records the decision. The feature must not discard either port.

const verifiedContext = {
  invocationId: 'invocation-1',
  correlationId: 'correlation-1',
  generationId: 'generation-1',
  principal: { principalId: 'owner-sub', kind: 'human', verifierId: 'auth-hono' },
  workspace: { bindingId: 'binding-1', workspaceId: 'workspace-1', revision: '1' },
  scopes: ['remote.control'],
  policyRevision: 'policy-1',
  issuedAt: '2026-01-01T00:00:00.000Z',
};

function sharedAuthority() {
  const seen = {
    verified: [] as unknown[],
    refused: 0,
    receipts: [] as Record<string, unknown>[],
    ports: undefined as { context: unknown; receipts: unknown } | undefined,
  };
  const context = {
    async verify(input: unknown) {
      seen.verified.push(input);
      if (seen.refused > 0) throw new Error('account authority refused the invocation');
      return verifiedContext;
    },
  };
  const receipts = {
    async append(receipt: unknown) {
      seen.receipts.push(receipt as Record<string, unknown>);
    },
  };
  return { seen, context, receipts };
}

const runtime = (ports: { context: unknown; receipts: unknown }) => createClusterMeshRuntime({
  generationId: 'remote-mesh-authority',
  config: { capacity: { poolSize: 1 } },
  context: ports.context as never,
  registration: { authorize: async () => ({ ok: false, reason: 'missing_registration' }) } as never,
  receipts: ports.receipts as never,
});

async function listen(
  t: { after: (fn: () => void) => void },
  app: { fetch(request: Request): Response | Promise<Response> },
): Promise<{ server: Server; port: number }> {
  const server = createServer(getRequestListener(app.fetch));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { server, port: (server.address() as { port: number }).port };
}

const requested = { 'x-invocation-id': 'invocation-1', 'x-correlation-id': 'correlation-1', 'x-generation-id': 'generation-1' };

test('an admitted request is verified and receipted through the shared authority', async (t) => {
  const authority = sharedAuthority();
  const module = createRemoteFeatureModule({
    enabled: true,
    createHandler: (input) => {
      authority.seen.ports = input as { context: unknown; receipts: unknown };
      return createRemoteNodeHandler(new Hono().get('/auth/callback', (c) => c.json({ route: 'auth-callback' })));
    },
  });
  const app = createClusterMeshPlugin({ runtime: runtime(authority), namespaces: [module], mounts: { '/apps': '/' } });
  const { port } = await listen(t, app);
  const answer = await fetch(`http://127.0.0.1:${port}/auth/callback`, { headers: requested });
  assert.equal(answer.status, 200);
  assert.deepEqual(await answer.json(), { route: 'auth-callback' });
  // The factory received the mesh ports themselves, not a copy or a stub.
  assert.equal(authority.seen.ports?.context, authority.context, 'the handler factory receives the mesh context port');
  assert.equal(authority.seen.ports?.receipts, authority.receipts, 'the handler factory receives the mesh receipts port');
  assert.deepEqual(authority.seen.verified, [{
    invocationId: 'invocation-1',
    correlationId: 'correlation-1',
    generationId: 'generation-1',
    method: 'GET',
    path: '/auth/callback',
  }], 'the invocation request carries the caller identifiers and the resolved route');
  assert.equal(authority.seen.receipts.length, 1, 'one admission receipt is recorded');
  assert.deepEqual(
    { stage: authority.seen.receipts[0].stage, decision: authority.seen.receipts[0].decision },
    { stage: 'verified', decision: 'accepted' },
  );
  assert.equal(authority.seen.receipts[0].invocationId, 'invocation-1');
  assert.equal(authority.seen.receipts[0].correlationId, 'correlation-1');
});

test('a refused invocation never reaches the remote handler and is receipted as refused', async (t) => {
  const authority = sharedAuthority();
  authority.seen.refused = 1;

  const module = createRemoteFeatureModule({
    enabled: true,
    createHandler: () => {

      return createRemoteNodeHandler(new Hono().get('/auth/callback', (c) => c.json({ route: 'auth-callback' })));
    },
  });
  const app = createClusterMeshPlugin({ runtime: runtime(authority), namespaces: [module], mounts: { '/apps': '/' } });
  const { port } = await listen(t, app);
  const answer = await fetch(`http://127.0.0.1:${port}/auth/callback`, { headers: requested });
  assert.equal(answer.status, 403, 'a refused invocation is refused, not served');
  assert.deepEqual(await answer.json(), { error: 'authority_refused' });
  assert.equal(authority.seen.receipts.length, 1, 'the refusal is recorded');
  assert.deepEqual(
    { stage: authority.seen.receipts[0].stage, decision: authority.seen.receipts[0].decision },
    { stage: 'verified', decision: 'refused' },
  );
  assert.equal(authority.seen.receipts[0].reason, 'account authority refused the invocation');
});

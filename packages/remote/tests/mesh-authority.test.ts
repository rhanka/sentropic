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

// N3 (round 2): the fixture derives the verified context FROM the invocation
// it was handed — identity echoed, generation owned by the authority — so a
// receipt bound to the verified context is distinguishable from one bound to
// the untrusted request headers.
function sharedAuthority(options: { readonly mismatchInvocation?: boolean; readonly receiptFails?: boolean } = {}) {
  const seen = {
    verified: [] as { invocationId: string; correlationId: string; generationId: string }[],
    refused: 0,
    receipts: [] as Record<string, unknown>[],
    receiptAttempts: 0,
    ports: undefined as { context: unknown; receipts: unknown } | undefined,
  };
  const context = {
    async verify(input: { invocationId: string; correlationId: string; generationId: string }) {
      seen.verified.push(input);
      if (seen.refused > 0) throw new Error('account authority refused the invocation');
      return {
        invocationId: options.mismatchInvocation ? 'verified-other-invocation' : input.invocationId,
        correlationId: input.correlationId,
        generationId: 'generation-verified',
        principal: { principalId: 'owner-sub', kind: 'human' as const, verifierId: 'auth-hono' },
        workspace: { bindingId: 'binding-1', workspaceId: 'workspace-1', revision: '1' },
        scopes: ['remote.control'],
        policyRevision: 'policy-1',
        issuedAt: '2026-01-01T00:00:00.000Z',
      };
    },
  };
  const receipts = {
    async append(receipt: unknown) {
      seen.receiptAttempts += 1;
      if (options.receiptFails) throw new Error('receipt port unavailable');
      seen.receipts.push(receipt as Record<string, unknown>);
    },
  };
  return { seen, context, receipts };
}

function hittingHandler(hits: { count: number }) {
  return () => createRemoteNodeHandler(new Hono().get('/auth/callback', (c) => {
    hits.count += 1;
    return c.json({ route: 'auth-callback' });
  }));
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

// B5/N3 (round 2): the receipt is built from the VERIFIED context — the
// authority's generation, not the generation the request merely claimed.
test('the accepted receipt is bound to the verified context', async (t) => {
  const authority = sharedAuthority();
  const hits = { count: 0 };
  const module = createRemoteFeatureModule({ enabled: true, createHandler: hittingHandler(hits) });
  const app = createClusterMeshPlugin({ runtime: runtime(authority), namespaces: [module], mounts: { '/apps': '/' } });
  const { port } = await listen(t, app);
  const answer = await fetch(`http://127.0.0.1:${port}/auth/callback`, { headers: requested });
  assert.equal(answer.status, 200);
  assert.equal(hits.count, 1);
  assert.equal(authority.seen.receipts.length, 1);
  assert.equal(authority.seen.receipts[0].generationId, 'generation-verified', 'the receipt generation is the verified one, not the claimed one');
  assert.equal(authority.seen.receipts[0].invocationId, 'invocation-1');
  assert.equal(authority.seen.receipts[0].correlationId, 'correlation-1');
  assert.equal(authority.seen.receipts[0].idempotencyKey, 'invocation-1:verified');
});

// B5/N3 (round 2): a verified context that answers a different invocation
// than the one presented is a refusal, receipted against the verified
// identity the authority actually asserted.
test('a mismatched verified context is refused and receipted against the verified identity', async (t) => {
  const authority = sharedAuthority({ mismatchInvocation: true });
  const hits = { count: 0 };
  const module = createRemoteFeatureModule({ enabled: true, createHandler: hittingHandler(hits) });
  const app = createClusterMeshPlugin({ runtime: runtime(authority), namespaces: [module], mounts: { '/apps': '/' } });
  const { port } = await listen(t, app);
  const answer = await fetch(`http://127.0.0.1:${port}/auth/callback`, { headers: requested });
  assert.equal(answer.status, 403, 'a mismatched verified context never reaches the handler');
  assert.deepEqual(await answer.json(), { error: 'authority_refused' });
  assert.equal(hits.count, 0);
  assert.equal(authority.seen.receipts.length, 1, 'the mismatch refusal is receipted');
  assert.equal(authority.seen.receipts[0].invocationId, 'verified-other-invocation', 'the receipt binds to the verified identity');
  assert.deepEqual(
    { stage: authority.seen.receipts[0].stage, decision: authority.seen.receipts[0].decision },
    { stage: 'verified', decision: 'refused' },
  );
  assert.match(String(authority.seen.receipts[0].reason), /does not match/);
});

// B5/N3 (round 2): when the receipts port cannot record an acceptance, the
// invocation is refused as unavailable instead of acting unreceipted.
test('an unavailable receipts port refuses an otherwise admitted invocation', async (t) => {
  const authority = sharedAuthority({ receiptFails: true });
  const hits = { count: 0 };
  const module = createRemoteFeatureModule({ enabled: true, createHandler: hittingHandler(hits) });
  const app = createClusterMeshPlugin({ runtime: runtime(authority), namespaces: [module], mounts: { '/apps': '/' } });
  const { port } = await listen(t, app);
  const answer = await fetch(`http://127.0.0.1:${port}/auth/callback`, { headers: requested });
  assert.equal(answer.status, 503, 'an unreceiptable acceptance is refused');
  assert.deepEqual(await answer.json(), { error: 'authority_unavailable' });
  assert.equal(authority.seen.receiptAttempts, 1, 'recording the acceptance was attempted');
  assert.equal(hits.count, 0, 'the handler never acts without a receipt');
});

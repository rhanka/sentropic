import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { test } from 'node:test';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import { WebSocket } from 'ws';
import { BrokerAudit } from '../src/audit/broker.ts';
import { createRemoteFeatureModule } from '../src/server/feature.ts';
import { createRemoteNodeHandler } from '../src/server/mesh.ts';
import { createRemoteMeshUpgrade, type RemoteMeshUpgrade } from '../src/server/mesh-upgrade.ts';

// B5: the remote feature is one namespace on a shared mesh instance, so every
// request it serves is admitted by the SAME account authority as Pages: the
// mesh-provided context verifies the invocation and the mesh-provided receipts
// port records the decision. The feature must not discard either port.

const runtimeGeneration = 'remote-mesh-authority';

// N3 (round 2): the fixture derives the verified context FROM the invocation
// it was handed — identity echoed, generation owned by the authority — so a
// receipt bound to the verified context is distinguishable from one bound to
// the untrusted request headers.
function sharedAuthority(options: { readonly mismatchInvocation?: boolean; readonly receiptFails?: boolean; readonly verifiedGeneration?: string } = {}) {
  const seen = {
    verified: [] as { invocationId: string; correlationId: string; generationId: string }[],
    refused: 0,
    receipts: [] as Record<string, unknown>[],
    unverifiedRefusals: [] as Record<string, unknown>[],
    receiptAttempts: 0,
    ports: undefined as { context: unknown; receipts: unknown } | undefined,
  };
  const context = {
    async verify(input: { invocationId: string; correlationId: string; generationId: string }) {
      seen.verified.push(input);
      if (seen.refused > 0) throw new Error('sensitive authority diagnostic');
      return {
        invocationId: options.mismatchInvocation ? 'verified-other-invocation' : input.invocationId,
        correlationId: input.correlationId,
        generationId: options.verifiedGeneration ?? runtimeGeneration,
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
  const unverifiedRefusals = {
    record(refusal: unknown) {
      seen.unverifiedRefusals.push(refusal as Record<string, unknown>);
    },
  };
  return { seen, context, receipts, unverifiedRefusals };
}

function hittingHandler(hits: { count: number }) {
  return () => createRemoteNodeHandler(new Hono().get('/auth/callback', (c) => {
    hits.count += 1;
    return c.json({ route: 'auth-callback' });
  }));
}

const runtime = (ports: { context: unknown; receipts: unknown }) => createClusterMeshRuntime({
  generationId: runtimeGeneration,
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

const requested = { 'x-invocation-id': 'invocation-1', 'x-correlation-id': 'correlation-1', 'x-generation-id': 'generation-claimed' };

test('an admitted request is verified and receipted through the shared authority', async (t) => {
  const authority = sharedAuthority();
  const module = createRemoteFeatureModule({
    enabled: true,
    generationId: runtimeGeneration,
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
    generationId: runtimeGeneration,
    method: 'GET',
    path: '/auth/callback',
  }], 'the invocation carries the caller identifiers, the resolved route and the generation of the bound runtime');
  assert.equal(authority.seen.receipts.length, 1, 'one admission receipt is recorded');
  assert.deepEqual(
    { stage: authority.seen.receipts[0].stage, decision: authority.seen.receipts[0].decision },
    { stage: 'verified', decision: 'accepted' },
  );
  assert.equal(authority.seen.receipts[0].invocationId, 'invocation-1');
  assert.equal(authority.seen.receipts[0].correlationId, 'correlation-1');
});

test('a refused invocation never reaches the remote handler and records an unverified refusal without a verified receipt', async (t) => {
  const authority = sharedAuthority();
  authority.seen.refused = 1;
  const hits = { count: 0 };

  const module = createRemoteFeatureModule({
    enabled: true,
    generationId: runtimeGeneration,
    unverifiedRefusals: authority.unverifiedRefusals,
    createHandler: hittingHandler(hits),
  });
  const app = createClusterMeshPlugin({ runtime: runtime(authority), namespaces: [module], mounts: { '/apps': '/' } });
  const { port } = await listen(t, app);
  const answer = await fetch(`http://127.0.0.1:${port}/auth/callback`, { headers: requested });
  assert.equal(answer.status, 403, 'a refused invocation is refused, not served');
  assert.deepEqual(await answer.json(), { error: 'authority_refused' });
  assert.equal(hits.count, 0);
  assert.equal(authority.seen.receipts.length, 0, 'verification failure must never produce a stage: verified receipt');
  assert.equal(authority.seen.unverifiedRefusals.length, 1, 'the refusal is recorded as an unverified attempt');
  const first = authority.seen.unverifiedRefusals[0];
  assert.equal(first.kind, 'unverified_refusal');
  assert.equal(first.stage, undefined);
  assert.equal(first.reason, 'account authority refused the invocation');
  assert.ok(!String(first.idempotencyKey).includes(requested['x-invocation-id']), 'idempotency key is never derived from caller headers');

  const repeat = await fetch(`http://127.0.0.1:${port}/auth/callback`, { headers: requested });
  assert.equal(repeat.status, 403);
  assert.equal(authority.seen.unverifiedRefusals.length, 2);
  assert.notEqual(authority.seen.unverifiedRefusals[1].idempotencyKey, first.idempotencyKey, 'repeated unverified attempts get distinct server-generated keys');
});

// B5/N3 (round 2): the receipt is built from the VERIFIED context — the
// authority's generation, not the generation the request merely claimed.
test('the accepted receipt is bound to the verified context', async (t) => {
  const authority = sharedAuthority();
  const hits = { count: 0 };
  const module = createRemoteFeatureModule({ enabled: true, generationId: runtimeGeneration, createHandler: hittingHandler(hits) });
  const app = createClusterMeshPlugin({ runtime: runtime(authority), namespaces: [module], mounts: { '/apps': '/' } });
  const { port } = await listen(t, app);
  const answer = await fetch(`http://127.0.0.1:${port}/auth/callback`, { headers: requested });
  assert.equal(answer.status, 200);
  assert.equal(hits.count, 1);
  assert.equal(authority.seen.receipts.length, 1);
  assert.equal(authority.seen.receipts[0].generationId, runtimeGeneration, 'the receipt generation is the bound one, not the claimed one');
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
  const module = createRemoteFeatureModule({ enabled: true, generationId: runtimeGeneration, createHandler: hittingHandler(hits) });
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

// The verified generation must be the one the bound runtime serves: a context
// verified for another generation is refused before any acceptance, and the
// caller's generation header is never an input of the decision.
test('a context verified for another generation is refused on http and never accepted', async (t) => {
  const authority = sharedAuthority({ verifiedGeneration: 'generation-foreign' });
  const hits = { count: 0 };
  const module = createRemoteFeatureModule({ enabled: true, generationId: runtimeGeneration, createHandler: hittingHandler(hits) });
  const app = createClusterMeshPlugin({ runtime: runtime(authority), namespaces: [module], mounts: { '/apps': '/' } });
  const { port } = await listen(t, app);
  // Claiming the foreign generation does not make it acceptable.
  for (const claimed of [{} as Record<string, string>, { 'x-generation-id': 'generation-foreign' }, { 'x-generation-id': runtimeGeneration }]) {
    const answer = await fetch(`http://127.0.0.1:${port}/auth/callback`, { headers: claimed });
    assert.equal(answer.status, 403);
    assert.deepEqual(await answer.json(), { error: 'authority_refused' });
  }
  assert.equal(hits.count, 0, 'the handler is never reached');
  assert.deepEqual(authority.seen.verified.map((input) => input.generationId), [runtimeGeneration, runtimeGeneration, runtimeGeneration],
    'the authority is always asked about the bound runtime generation');
  assert.deepEqual(authority.seen.receipts.map((receipt) => [receipt.decision, receipt.generationId]),
    Array.from({ length: 3 }, () => ['refused', 'generation-foreign']), 'only refusals are receipted');
  assert.match(String(authority.seen.receipts[0].reason), /generation does not match/);
});

// B5/N3 (round 2): when the receipts port cannot record an acceptance, the
// invocation is refused as unavailable instead of acting unreceipted.
test('an unavailable receipts port refuses an otherwise admitted invocation', async (t) => {
  const authority = sharedAuthority({ receiptFails: true });
  const hits = { count: 0 };
  const module = createRemoteFeatureModule({ enabled: true, generationId: runtimeGeneration, createHandler: hittingHandler(hits) });
  const app = createClusterMeshPlugin({ runtime: runtime(authority), namespaces: [module], mounts: { '/apps': '/' } });
  const { port } = await listen(t, app);
  const answer = await fetch(`http://127.0.0.1:${port}/auth/callback`, { headers: requested });
  assert.equal(answer.status, 503, 'an unreceiptable acceptance is refused');
  assert.deepEqual(await answer.json(), { error: 'authority_unavailable' });
  assert.equal(authority.seen.receiptAttempts, 1, 'recording the acceptance was attempted');
  assert.equal(hits.count, 0, 'the handler never acts without a receipt');
});

// B5 (round 2): upgrade admission goes through the SAME shared authority as
// HTTP — the registered feature wraps its upgrade surface, so a websocket or
// trunk upgrade is verified and receipted before any handshake completes.
const upgradeOrigin = 'https://preprod.remote.sent-tech.ca';
const upgradeCookie = '__Host-remote_session';

function featureUpgradeServer(
  t: { after: (fn: () => void) => void },
  authority: ReturnType<typeof sharedAuthority>,
  seen: { browserAdmissions: number; trunkDials: number },
): Promise<{ port: number; upgrade: RemoteMeshUpgrade }> {
  const portAuthority = {
    context: authority.context,
    receipts: authority.receipts,
  };
  const upgrade = createRemoteMeshUpgrade({
    origin: upgradeOrigin,
    cookieName: upgradeCookie,
    audit: new BrokerAudit({ log: () => undefined, metric: () => undefined, audit: { isReady: () => true, append: async () => undefined } }),
    trunk: {
      dial: () => {
        seen.trunkDials += 1;
        return { attachment: undefined as never, socket: { write: () => true, flush: async () => undefined, close: () => undefined }, trunkId: 'trunk-authority' };
      },
    },
  });
  upgrade.browserPort.install('/ws/v1', async () => {
    seen.browserAdmissions += 1;
    return { connectionId: 'connection-authority', receive: () => undefined, disconnect: () => undefined };
  });
  const module = createRemoteFeatureModule({
    enabled: true,
    generationId: runtimeGeneration,
    unverifiedRefusals: authority.unverifiedRefusals,
    createHandler: () => createRemoteNodeHandler(new Hono()),
    createUpgrade: () => upgrade.upgrade,
  });
  const app = createClusterMeshPlugin({ runtime: runtime(portAuthority), namespaces: [module], mounts: { '/apps': '/' } });
  const surface = module.createUpgrade?.({ ...portAuthority, generationId: runtimeGeneration } as never);
  assert.ok(surface, 'the enabled feature exposes an upgrade surface');
  const server = createServer(getRequestListener(app.fetch));
  server.on('upgrade', (incoming: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = incoming.url ?? '/';
    const path = url.split('?', 1)[0];
    const route = surface.paths.find((declared) => declared === path) ?? path;
    void surface.handle({ url, method: incoming.method ?? 'GET', path, route, headers: incoming.headers }, { request: incoming, socket, head });
  });
  t.after(() => { void upgrade.close(); });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      t.after(() => { server.closeAllConnections(); server.close(); });
      resolve({ port: (server.address() as { port: number }).port, upgrade });
    });
  });
}

function wsOpen(socket: WebSocket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
    socket.once('unexpected-response', (_request, response) => reject(new Error(`status ${response.statusCode}`)));
  });
}

test('a browser upgrade is admitted and receipted through the shared authority', async (t) => {
  const authority = sharedAuthority();
  const seen = { browserAdmissions: 0, trunkDials: 0 };
  const { port } = await featureUpgradeServer(t, authority, seen);
  const peer = new WebSocket(`ws://127.0.0.1:${port}/ws/v1`, {
    headers: { origin: upgradeOrigin, cookie: `${upgradeCookie}=valid-token`, ...requested },
  });
  t.after(() => peer.terminate());
  await wsOpen(peer);
  assert.equal(seen.browserAdmissions, 1, 'the admitted upgrade reaches the browser port');
  assert.equal(authority.seen.receipts.length, 1, 'the upgrade acceptance is receipted');
  assert.equal(authority.seen.receipts[0].generationId, runtimeGeneration, 'the upgrade receipt binds to the bound runtime generation');
  assert.equal(authority.seen.receipts[0].invocationId, 'invocation-1');
});

test('a context verified for another generation is refused on upgrades before any handshake', async (t) => {
  const authority = sharedAuthority({ verifiedGeneration: 'generation-foreign' });
  const seen = { browserAdmissions: 0, trunkDials: 0 };
  const { port } = await featureUpgradeServer(t, authority, seen);
  const claimed = { 'x-generation-id': 'generation-foreign' };
  const browser = new WebSocket(`ws://127.0.0.1:${port}/ws/v1`, {
    headers: { origin: upgradeOrigin, cookie: `${upgradeCookie}=valid-token`, ...claimed },
  });
  t.after(() => browser.terminate());
  await assert.rejects(wsOpen(browser), /status 403/, 'browser upgrade refused for a foreign generation');
  const trunk = new WebSocket(`ws://127.0.0.1:${port}/trunk/v1`, { headers: claimed });
  t.after(() => trunk.terminate());
  await assert.rejects(wsOpen(trunk), /status 403/, 'trunk upgrade refused for a foreign generation');
  assert.deepEqual(seen, { browserAdmissions: 0, trunkDials: 0 });
  assert.deepEqual(authority.seen.verified.map((input) => input.generationId), [runtimeGeneration, runtimeGeneration]);
  assert.deepEqual(authority.seen.receipts.map((receipt) => receipt.decision), ['refused', 'refused']);
});

test('an upgrade whose acceptance cannot be receipted is refused with 503 before dial', async (t) => {
  const authority = sharedAuthority({ receiptFails: true });
  const seen = { browserAdmissions: 0, trunkDials: 0 };
  const { port } = await featureUpgradeServer(t, authority, seen);
  const browser = new WebSocket(`ws://127.0.0.1:${port}/ws/v1`, {
    headers: { origin: upgradeOrigin, cookie: `${upgradeCookie}=valid-token`, ...requested },
  });
  t.after(() => browser.terminate());
  await assert.rejects(wsOpen(browser), /status 503/, 'browser upgrade refused when its receipt cannot be recorded');
  const trunk = new WebSocket(`ws://127.0.0.1:${port}/trunk/v1`, { headers: { ...requested } });
  t.after(() => trunk.terminate());
  await assert.rejects(wsOpen(trunk), /status 503/, 'trunk upgrade refused when its receipt cannot be recorded');
  assert.equal(seen.browserAdmissions, 0, 'no browser admission without a receipt');
  assert.equal(seen.trunkDials, 0, 'no trunk dial without a receipt');
});

// N2 (round 2/3): the lazily cached handler and upgrade surface bind to an
// explicit runtime-generation identifier and keep an immutable snapshot of the
// bound input. Two different generations sharing the SAME port objects must
// fail loudly instead of silently inheriting the stale binding.
test('cached handler and upgrade stay bound to their originating runtime generation', () => {
  const shared = sharedAuthority();
  const other = sharedAuthority();
  const calls = { handler: 0, upgrade: 0 };
  const module = createRemoteFeatureModule({
    enabled: true,
    createHandler: () => { calls.handler += 1; return createRemoteNodeHandler(new Hono()); },
    createUpgrade: () => {
      calls.upgrade += 1;
      return { paths: ['/ws/v1'], handle: () => undefined };
    },
  });
  const gen1Ports = { context: shared.context, receipts: shared.receipts, generationId: 'generation-1' };
  const gen2SamePorts = { context: shared.context, receipts: shared.receipts, generationId: 'generation-2' };
  const gen1OtherPorts = { context: other.context, receipts: other.receipts, generationId: 'generation-1' };

  assert.throws(
    () => module.createRouter({ context: shared.context, receipts: shared.receipts } as never),
    /generationId/,
    'binding without an explicit runtime generation identifier is rejected',
  );

  module.createRouter(gen1Ports as never);
  module.createRouter({ ...gen1Ports } as never);
  assert.equal(calls.handler, 1, 'the same runtime generation and ports reuse the cached handler');

  // Two different generations sharing the SAME port objects must be rejected.
  assert.throws(
    () => module.createRouter(gen2SamePorts as never),
    /single runtime/,
    'a second runtime generation sharing the same port objects must not inherit the cached handler',
  );
  assert.equal(calls.handler, 1, 'the foreign generation never builds a handler on this module');

  // Mutating the bound input after first bind must not alter the immutable snapshot.
  gen1Ports.generationId = 'generation-mutated';
  assert.throws(
    () => module.createRouter(gen1Ports as never),
    /single runtime/,
    'mutating the caller input object after binding does not mutate the bound snapshot',
  );

  assert.throws(
    () => module.createRouter(gen1OtherPorts as never),
    /single runtime/,
    'different port objects under the same generation label are also rejected',
  );

  module.createUpgrade?.({ context: shared.context, receipts: shared.receipts, generationId: 'generation-1' } as never);
  module.createUpgrade?.({ context: shared.context, receipts: shared.receipts, generationId: 'generation-1' } as never);
  assert.equal(calls.upgrade, 1, 'the same runtime generation reuses the cached upgrade surface');
  assert.throws(
    () => module.createUpgrade?.(gen2SamePorts as never),
    /single runtime/,
    'a second runtime generation sharing the same port objects must not inherit the cached upgrade surface',
  );
});

test('an upgrade the authority refuses is refused with 403 before dial without a verified receipt', async (t) => {
  const authority = sharedAuthority();
  authority.seen.refused = 1;
  const seen = { browserAdmissions: 0, trunkDials: 0 };
  const { port } = await featureUpgradeServer(t, authority, seen);
  const trunk = new WebSocket(`ws://127.0.0.1:${port}/trunk/v1`, { headers: { ...requested } });
  t.after(() => trunk.terminate());
  await assert.rejects(wsOpen(trunk), /status 403/, 'a refused authority refuses the upgrade handshake');
  assert.equal(seen.trunkDials, 0);
  assert.equal(authority.seen.receipts.length, 0, 'failed upgrade verification must never produce a stage: verified receipt');
  assert.equal(authority.seen.unverifiedRefusals.length, 1, 'the upgrade refusal is recorded as an unverified attempt');
  assert.equal(authority.seen.unverifiedRefusals[0].kind, 'unverified_refusal');
  assert.equal(authority.seen.unverifiedRefusals[0].reason, 'account authority refused the invocation');
  assert.ok(!String(authority.seen.unverifiedRefusals[0].idempotencyKey).includes(requested['x-invocation-id']));
});

import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { test } from 'node:test';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import type { ClusterMeshHonoNamespaceModule } from '@sentropic/cluster-mesh';
import { createRemoteFeatureModule } from '../src/server/feature.ts';
import { createRemoteMeshRouterFromHandler, createRemoteNodeHandler, hasDotResolutionDrift } from '../src/server/mesh.ts';

const refused = (what: string) => async (): Promise<never> => { throw new Error(`${what} refused`); };

// The shared account authority derives its verified context from the
// invocation it was handed (N3): identity echoed, principal fixed.
const verifiedFrom = (input: { invocationId: string; correlationId: string; generationId: string }) => ({
  invocationId: input.invocationId,
  correlationId: input.correlationId,
  generationId: input.generationId,
  principal: { principalId: 'owner-sub', kind: 'human' as const, verifierId: 'auth-hono' },
  workspace: { bindingId: 'binding-1', workspaceId: 'workspace-1', revision: '1' },
  scopes: ['remote.control'],
  policyRevision: 'policy-1',
  issuedAt: '2026-01-01T00:00:00.000Z',
});

const boundAuthority = () => ({
  generationId: 'remote-mesh-isolation',
  context: { verify: async (input: Parameters<typeof verifiedFrom>[0]) => verifiedFrom(input) },
  receipts: { append: async () => undefined },
});

const runtime = () => createClusterMeshRuntime({
  generationId: 'remote-mesh-isolation',
  config: { capacity: { poolSize: 1 } },
  // The feature admits through the shared authority; these tests exercise
  // mounting, not admission, so the context admits and records nothing.
  context: { verify: async (input) => verifiedFrom(input) },
  registration: { authorize: refused('cluster registration') },
  receipts: { append: async () => undefined },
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

// Both features are mounted at the root of their own public origin, the way
// `composeRemoteRoot` and the Pages deployment mount them on one instance.
const remoteModule = (): ClusterMeshHonoNamespaceModule => createRemoteFeatureModule({
  enabled: true,
  generationId: 'remote-mesh-isolation',
  claims: ['/remote-ui'],
  createHandler: () => createRemoteNodeHandler(new Hono()
    .get('/auth/callback', (c) => c.json({ route: 'remote-auth' }))
    .get('/remote-ui/status', (c) => c.json({ route: 'remote-ui' }))),
});

// The mutualized neighbour: its own routes, none of them a remote prefix.
const neighbourModule = (): ClusterMeshHonoNamespaceModule => ({
  namespace: '/pages',
  enabled: true,
  createRouter: () => new Hono()
    .get('/enrol/enrolment/v1/open', (c) => c.json({ route: 'pages-enrolment' }))
    .get('/session/control/drive', (c) => c.json({ route: 'pages-session' })),
});

const orders = () => [
  ['remote first', [remoteModule(), neighbourModule()]],
  ['neighbour first', [neighbourModule(), remoteModule()]],
] as const;

test('the remote namespace never claims the routes of another namespace', async (t) => {
  for (const [name, namespaces] of orders()) {
    const plugin = createClusterMeshPlugin({
      runtime: runtime(),
      namespaces,
      mounts: { '/apps': '/', '/pages': '/' },
    });
    const { port } = await listen(t, plugin);
    // Paths the remote namespace does not declare belong to its neighbour, in
    // either registration order: the native handler must not turn them into a
    // remote 404.
    const enrolment = await fetch(`http://127.0.0.1:${port}/enrol/enrolment/v1/open`);
    assert.equal(enrolment.status, 200, `${name}: the neighbour route is served`);
    assert.deepEqual(await enrolment.json(), { route: 'pages-enrolment' }, `${name}: the neighbour answers it`);
    const session = await fetch(`http://127.0.0.1:${port}/session/control/drive`);
    assert.deepEqual(await session.json(), { route: 'pages-session' }, `${name}: every neighbour route survives`);
    // The remote namespace still answers the prefixes it does own.
    const remoteAuth = await fetch(`http://127.0.0.1:${port}/auth/callback`);
    assert.deepEqual(await remoteAuth.json(), { route: 'remote-auth' }, `${name}: the remote keeps its own claim`);
    // Nothing claims this path: it stays unclaimed instead of hitting a
    // remote catch-all.
    assert.equal((await fetch(`http://127.0.0.1:${port}/unclaimed`)).status, 404, `${name}: no namespace claims it`);
  }
});

// B4 (round 2): an unrestricted root claim reclaims every neighbour route
// regardless of registration order, and overlapping claims make ownership
// ambiguous. Both are rejected, in either order. The literal `/` is the one
// root spelling accepted: it owns the exact root and nothing below it.
test('a root claim is exact: every wildcard or aliased root is rejected', () => {
  const handler = createRemoteNodeHandler(new Hono());
  const authority = boundAuthority();
  for (const claim of ['/*', '//', '/.', '/x/..', '/%2e']) {
    assert.throws(
      () => createRemoteMeshRouterFromHandler(handler, [claim], authority),
      /unrestricted root claim/,
      `the router factory refuses ${claim}`,
    );
    assert.throws(
      () => createRemoteFeatureModule({ enabled: true, claims: [claim], createHandler: () => handler }),
      /unrestricted root claim/,
      `the feature refuses ${claim} at preparation`,
    );
  }
  assert.throws(
    () => createRemoteMeshRouterFromHandler(handler, ['/', '/'], authority),
    /overlapping namespace claims/,
    'the exact root has one owner',
  );
  assert.doesNotThrow(() => createRemoteMeshRouterFromHandler(handler, ['/', '/auth'], authority));
});

test('an exact root claim leaves every neighbour route to its owner, in either order', async (t) => {
  const rooted = () => createRemoteFeatureModule({
    enabled: true,
    generationId: 'remote-mesh-isolation',
    claims: ['/'],
    createHandler: () => createRemoteNodeHandler(new Hono().all('*', (c) => c.json({ route: 'remote', path: c.req.path }))),
  });
  for (const [name, namespaces] of [
    ['remote first', [rooted(), neighbourModule()]],
    ['neighbour first', [neighbourModule(), rooted()]],
  ] as const) {
    const plugin = createClusterMeshPlugin({ runtime: runtime(), namespaces, mounts: { '/apps': '/', '/pages': '/' } });
    const { port } = await listen(t, plugin);
    const root = await fetch(`http://127.0.0.1:${port}/`);
    assert.deepEqual(await root.json(), { route: 'remote', path: '/' }, `${name}: the remote owns the exact root`);
    const neighbour = await fetch(`http://127.0.0.1:${port}/session/control/drive`);
    assert.deepEqual(await neighbour.json(), { route: 'pages-session' }, `${name}: the neighbour keeps its routes`);
    assert.equal((await fetch(`http://127.0.0.1:${port}/unclaimed`)).status, 404, `${name}: the root is not a wildcard`);
  }
});

test('overlapping claims are rejected in both registration orders', () => {
  const handler = createRemoteNodeHandler(new Hono());
  const authority = boundAuthority();
  for (const claims of [['/auth', '/auth/callback'], ['/auth/callback', '/auth']] as const) {
    assert.throws(
      () => createRemoteMeshRouterFromHandler(handler, [...claims], authority),
      /overlapping namespace claims/,
      `${claims.join(' then ')} must be rejected`,
    );
  }
  assert.throws(
    () => createRemoteMeshRouterFromHandler(handler, ['/remote-ui', '/remote-ui'], authority),
    /overlapping namespace claims/,
    'a duplicated claim overlaps itself',
  );
  // The feature's own declared prefixes are part of its ownership: a host
  // claim that repeats or nests one of them is ambiguous too.
  assert.throws(
    () => createRemoteFeatureModule({ enabled: true, claims: ['/auth'], createHandler: () => handler }),
    /overlapping namespace claims/,
    're-claiming a root-declared prefix is rejected',
  );
  assert.throws(
    () => createRemoteFeatureModule({ enabled: true, claims: ['/ws/v1/extra'], createHandler: () => handler }),
    /overlapping namespace claims/,
    'nesting inside a root-declared prefix is rejected',
  );
  // Segment boundaries are not overlaps: /auth and /authentication are
  // disjoint prefixes and stay registrable.
  assert.doesNotThrow(() => createRemoteMeshRouterFromHandler(handler, ['/auth', '/authentication'], authority));
  assert.doesNotThrow(() => createRemoteFeatureModule({ enabled: true, claims: ['/authentication'], createHandler: () => handler }));
});

test('parameterized and pattern claims are rejected as ambiguous namespace ownership', () => {
  const handler = createRemoteNodeHandler(new Hono());
  const authority = boundAuthority();
  for (const claim of ['/:tenant', '/auth/:id', '/remote/:id?', '/files/:name{.*}', '/auth/:id/callback', '/a+b', '/a(b)']) {
    assert.throws(
      () => createRemoteMeshRouterFromHandler(handler, [claim], authority),
      /literal|parameterized|unrestricted/,
      `router factory refuses parameterized/pattern claim ${claim}`,
    );
    assert.throws(
      () => createRemoteFeatureModule({ enabled: true, claims: [claim], createHandler: () => handler }),
      /literal|parameterized|unrestricted/,
      `feature refuses parameterized/pattern claim ${claim}`,
    );
  }
  assert.throws(
    () => createRemoteMeshRouterFromHandler(handler, ['/pages', '/:tenant'], authority),
    /literal|parameterized|overlapping/,
    'a parameterized claim overlapping another route is rejected',
  );
});

// N1 (round 2): mount resolution alone does not prove the native handler
// receives the namespace-relative path. Under the default mount, a root
// mount and a custom mount, the handler must see `/auth/callback` — query
// included — never the mount-prefixed public path.
test('the native handler receives the namespace-relative path under every mount', async (t) => {
  const cases = [
    ['default mount', undefined, '/apps/auth/callback'],
    ['root mount', { '/apps': '/' }, '/auth/callback'],
    ['custom mount', { '/apps': '/remote' }, '/remote/auth/callback'],
  ] as const;
  for (const [name, mounts, publicPath] of cases) {
    const module = createRemoteFeatureModule({
      enabled: true,
      generationId: 'remote-mesh-isolation',
      createHandler: () => createRemoteNodeHandler(new Hono()
        .get('/auth/callback', (c) => c.json({ path: c.req.path, probe: c.req.query('probe') ?? null }))),
    });
    const plugin = createClusterMeshPlugin({ runtime: runtime(), namespaces: [module], mounts });
    const { port } = await listen(t, plugin);
    const answer = await fetch(`http://127.0.0.1:${port}${publicPath}?probe=kept`);
    assert.equal(answer.status, 200, `${name}: the native handler answers`);
    assert.deepEqual(await answer.json(), { path: '/auth/callback', probe: 'kept' }, `${name}: namespace-relative path, query preserved`);
  }
});

test('the namespace prefix never becomes public on a root mount', async (t) => {
  for (const [name, namespaces] of orders()) {
    const plugin = createClusterMeshPlugin({
      runtime: runtime(),
      namespaces,
      mounts: { '/apps': '/', '/pages': '/' },
    });
    const { port } = await listen(t, plugin);
    assert.equal((await fetch(`http://127.0.0.1:${port}/apps/auth/callback`)).status, 404, `${name}: /apps stays private`);
  }
});

function rawGet(port: number, rawPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: rawPath, method: 'GET', agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('claims with overlapping normalised forms and encoded separators are rejected', () => {
  const handler = createRemoteNodeHandler(new Hono());
  const authority = boundAuthority();
  for (const claims of [
    ['/auth', '/./auth'],
    ['/auth', '/x/../auth'],
    ['/auth', '//auth'],
    ['/auth', '/%61uth'],
  ] as const) {
    assert.throws(
      () => createRemoteMeshRouterFromHandler(handler, [...claims], authority),
      /overlapping|normalized|encoded/,
      `${claims.join(' vs ')} must be rejected`,
    );
  }
  for (const bad of ['/auth%2Fcallback', '/auth%5Ccallback', '/auth%252Fcallback', '/auth\\callback', '/x/..']) {
    assert.throws(
      () => createRemoteMeshRouterFromHandler(handler, [bad], authority),
      /unrestricted|encoded|separator|backslash|canonical/i,
      `non-canonical or encoded claim ${bad} must be rejected`,
    );
  }
});

test('path rewriting supports mounts containing the claim and refuses encoded separators, dot segments and repeated slashes', async (t) => {
  for (const mount of ['/auth', '/remote/auth'] as const) {
    const hits = { count: 0 };
    const module = createRemoteFeatureModule({
      enabled: true,
      generationId: 'remote-mesh-isolation',
      createHandler: () => createRemoteNodeHandler(new Hono()
        .get('/auth/callback', (c) => {
          hits.count += 1;
          return c.json({ path: c.req.path, probe: c.req.query('probe') ?? null });
        })),
    });
    const plugin = createClusterMeshPlugin({ runtime: runtime(), namespaces: [module], mounts: { '/apps': mount } });
    const { port } = await listen(t, plugin);
    const ok = await rawGet(port, `${mount}/auth/callback?probe=kept`);
    assert.equal(ok.status, 200, `mount ${mount} serves ${mount}/auth/callback`);
    assert.deepEqual(JSON.parse(ok.body), { path: '/auth/callback', probe: 'kept' });
    // The namespace-relative path is never public on its own: the claim is
    // only reachable below the mount, under either mount.
    assert.equal((await rawGet(port, '/auth/callback')).status, 404, `mount ${mount} keeps /auth/callback private`);
  }

  const hits = { count: 0 };
  const module = createRemoteFeatureModule({
    enabled: true,
    generationId: 'remote-mesh-isolation',
    createHandler: () => createRemoteNodeHandler(new Hono()
      .all('*', (c) => { hits.count += 1; return c.json({ path: c.req.path }); })),
  });
  const plugin = createClusterMeshPlugin({ runtime: runtime(), namespaces: [module] });
  const { port } = await listen(t, plugin);
  const unsafePaths = [
    '/apps/auth%2Fcallback',
    '/apps/auth/sub%2Fcallback',
    '/apps/auth/sub%5Ccallback',
    '/apps/auth/sub\\callback',
    '/apps/auth/sub%252Fcallback',
    '/apps/auth/sub%255Ccallback',
    '/apps/auth/./callback',
    '/apps/auth/sub/../callback',
    '/apps/auth/../secret',
    '/apps/auth/%2e/callback',
    '/apps/auth/%2e%2e/secret',
    '/apps//auth/callback',
    '/apps/auth//callback',
    // R4-1 (round 4): a control character wrapped around a dot segment is not
    // equal to the dot segment, so a plain dot check lets it through — and the
    // WHATWG URL parser strips tabs, CR and LF before resolving, which would
    // turn the rewritten target into a plain parent-relative path.
    '/apps/auth/%09..%09/secret',
    '/apps/auth/%0A..%0A/secret',
    '/apps/auth/%0D..%0D/secret',
    // R5-1 (round 5): the URL parser also strips a leading or trailing U+0020
    // space before resolving its input, so an encoded space after a dot
    // segment turns it into a parent escape: the path admitted and receipted
    // is `/auth/.. ` (or `/ws/v1/.. `), while the handler is handed `/` (or
    // `/ws/`) — a parent route outside the claim.
    '/apps/auth/..%20',
    '/apps/auth/%2e%2e%20',
    '/apps/auth/.%20',
    '/apps/ws/v1/..%20',
  ];
  for (const unsafe of unsafePaths) {
    const res = await rawGet(port, unsafe);
    assert.ok(res.status === 400 || res.status === 404, `unsafe path ${unsafe} must be refused (got ${res.status})`);
  }
  assert.equal(hits.count, 0, 'none of the unsafe paths may reach the native handler');
});

// R6-1 (round 6): every vector above is refused by the dot, edge-space and
// control-character checks before the structural guard runs, so the guard and
// the non-ASCII claim round-trip had no direct coverage.
test('the drift guard refuses a target its own re-parse would not name', () => {
  // A raw `#` fragment is the case only this layer refuses: the parser
  // truncates the pathname at `#` while the path admitted and receipted keeps
  // it, so the handler would route a path no receipt names.
  assert.equal(hasDotResolutionDrift('/auth/callback#frag', '/auth/callback#frag', '/auth'), true, 'a raw fragment drifts');
  // A parent escape, were it ever to reach this layer.
  assert.equal(hasDotResolutionDrift('/auth/../secret', '/auth/../secret', '/auth'), true, 'a resolved parent escape leaves the claim');
});

test('the drift guard admits encoded segments under a non-ASCII claim', async (t) => {
  // Legitimate targets: the claim prefix is compared in encoded form and the
  // segments are compared decoded, so neither a non-ASCII claim nor an
  // encoded character inside a segment is a drift.
  for (const [rewritten, admitted, claimPrefix] of [
    ['/caf%C3%A9/statut', '/café/statut', '/caf%C3%A9'],
    ['/auth/a%20b', '/auth/a%20b', '/auth'],
    ['/auth/file%2Etxt', '/auth/file%2Etxt', '/auth'],
    ['/auth/a%3Fb', '/auth/a%3Fb', '/auth'],
    ['/auth/callback?probe=kept', '/auth/callback', '/auth'],
  ] as const) {
    assert.equal(hasDotResolutionDrift(rewritten, admitted, claimPrefix), false, `${rewritten} must not drift`);
  }
  // The same targets through the dispatch that calls the guard: each one
  // reaches the native handler with its own path.
  const hits: string[] = [];
  const module = createRemoteFeatureModule({
    enabled: true,
    generationId: 'remote-mesh-isolation',
    claims: ['/café'],
    createHandler: () => createRemoteNodeHandler(new Hono()
      .all('*', (c) => { hits.push(c.req.path); return c.json({ path: c.req.path }); })),
  });
  const plugin = createClusterMeshPlugin({ runtime: runtime(), namespaces: [module] });
  const { port } = await listen(t, plugin);
  for (const [probe, path] of [
    ['/apps/caf%C3%A9/statut', '/café/statut'],
    ['/apps/auth/a%20b', '/auth/a b'],
    ['/apps/auth/file%2Etxt', '/auth/file.txt'],
    ['/apps/auth/a%3Fb', '/auth/a%3Fb'],
  ] as const) {
    const res = await rawGet(port, probe);
    assert.equal(res.status, 200, `${probe} must be admitted (got ${res.status})`);
    assert.deepEqual(JSON.parse(res.body), { path }, `${probe} reaches the handler with its own path`);
  }
  assert.deepEqual(hits, ['/café/statut', '/auth/a b', '/auth/file.txt', '/auth/a%3Fb'], 'the guard refuses none of them');
});

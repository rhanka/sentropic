import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import type { VerifiedInvocationContext } from '@sentropic/contracts';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';

import {
  MOUNTED_NAMESPACE_REGISTRY,
  PRODUCT_CLUSTER_MESH_MOUNTS,
  ROOT_MOUNT_REMAPS,
  UNAVAILABLE_CLUSTER_MESH_GENERATION,
  app as productApp,
  buildProductHealthSnapshot,
  mountProductClusterMeshPrefix,
  mountProductMemoryRoot,
} from '../../src/app';
import { requireAuth } from '../../src/middleware/auth';
import { resolveClientIp } from '../../src/utils/client-ip';
import { createCmMagicLink, sha256Hex } from '../../src/services/identity/cm-proofs';
import { revokeSession, validateSession } from '../../src/services/session-manager';
import {
  createMemoryNamespaceModule,
  MEMORY_FENCE_PATHS,
  MEMORY_PATHS,
  productMemoryModule,
} from '../../src/routes/namespaces/memory';
import {
  CONTRACT_MANIFEST_JSON_SHA256,
  CONTRACT_MANIFEST_SHA256,
  RECEIVER_ROUTE_TABLE,
} from '../../src/routes/session-content/route-table';
import {
  authenticatedRequest,
  cleanupAuthData,
  createAuthenticatedUser,
  unauthenticatedRequest,
} from '../utils/auth-helper';

// The two deployed product mounts of the /memory projection: the
// cluster-mesh prefix mount and the direct mesh root mount. Both are served
// by the same product module, so their handler chain and auth fence must be
// equivalent.
const PRODUCT_MEMORY_MOUNT_PREFIXES = ['/api/v1/memory', '/memory'] as const;

// File reads derive from this module's location, never process.cwd(), so the
// suite resolves the same files under any runner root (D5).
const apiRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const readRepoFile = (...parts: string[]): string =>
  readFileSync(join(apiRoot, ...parts), 'utf8');

const verified: VerifiedInvocationContext = {
  invocationId: 'invocation-1', correlationId: 'correlation-1', generationId: 'generation-1',
  principal: { principalId: 'principal-1', kind: 'human', verifierId: 'verifier-1' },
  workspace: { bindingId: 'binding-1', workspaceId: 'workspace-1', revision: '7' },
  scopes: ['memory:query'], policyRevision: 'policy-3', issuedAt: '2026-08-31T12:00:00.000Z',
};

const runtime = createClusterMeshRuntime({
  generationId: 'generation-1',
  config: { capacity: { poolSize: 1 } },
  context: { verify: vi.fn(async () => verified) },
  registration: { authorize: vi.fn(async () => ({ ok: false, reason: 'missing_registration' })) },
  receipts: { append: vi.fn(async () => undefined) },
});

const ingestBody = {
  citation: {
    sessionId: 'session-1',
    entryId: 'entry-1',
    ordinal: 1,
    contentDigest: 'sha256:61428ad1c2cb0a1e09e0b0235b0f16b1b8a2e38eb2eb1b1d0e0e5b7ad6c4e21c',
  },
  metamodelClass: 'turn_text',
  payloadDigestSha256: 'sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  idempotencyKey: 'idem-1',
  transcriptUtf8: 'sample turn',
};

// Row 22 conductor decision: the projection runs row 21's authority gate ahead
// of its degraded refusal, so a write without a structurally valid mandate
// carrier is refused 401 before any 503, and only a carried write reaches the
// degraded answer. The composition has no trust root to verify a signature
// with (it has no store to write to), so it reads the carrier and fails closed
// on its absence or malformation, exactly as the enabled router does first.
const MEMORY_MANDATE = {
  'x-sentropic-h2a-mandate': Buffer.from('{"kind":"MANDATE"}', 'utf8').toString('base64url'),
};

const postIngest = (
  path: string,
  sessionToken: string,
  headers: Record<string, string> = {},
) => authenticatedRequest(productApp, 'POST', path, sessionToken, ingestBody, headers);

afterEach(async () => {
  await cleanupAuthData();
});

it('/api/v1/memory/v1/* and /memory/v1/* are both projected, and the 38-route receiver table is untouched', async () => {
  const user = await createAuthenticatedUser('editor');

  const healthBodies = await Promise.all(PRODUCT_MEMORY_MOUNT_PREFIXES.map(async (prefix) => {
    const response = await authenticatedRequest(
      productApp, 'GET', `${prefix}/v1/health`, user.sessionToken!,
    );
    expect(response.status, prefix).toBe(200);
    return response.json();
  }));
  expect(healthBodies[1]).toEqual(healthBodies[0]);
  expect(healthBodies[0]).toMatchObject({
    state: 'degraded',
    degradedReason: 'remote_unreachable',
    userVisibleBanner: expect.any(String),
    pendingOutboxUnits: 0,
  });

  // A write the caller did not mandate is refused before the degraded answer,
  // with the very body row 21's enabled router returns, on both mounts.
  const unmandated = await Promise.all(PRODUCT_MEMORY_MOUNT_PREFIXES.map(async (prefix) => {
    const response = await postIngest(`${prefix}/v1/session-front/ingest`, user.sessionToken!);
    expect(response.status, prefix).toBe(401);
    return response.json();
  }));
  expect(unmandated[1]).toEqual(unmandated[0]);
  expect(unmandated[0]).toEqual({
    error: { code: 'INVALID_CARRIER', message: 'no mandate carrier', retriable: false },
  });

  const ingestBodies = await Promise.all(PRODUCT_MEMORY_MOUNT_PREFIXES.map(async (prefix) => {
    const response = await postIngest(
      `${prefix}/v1/session-front/ingest`, user.sessionToken!, MEMORY_MANDATE,
    );
    expect(response.status, prefix).toBe(503);
    return response.json();
  }));
  expect(ingestBodies[1]).toEqual(ingestBodies[0]);
  expect(ingestBodies[0]).toMatchObject({
    error: { code: 'cluster_mesh_memory_degraded', retriable: true },
  });

  // Both mounts share one prefix auth fence: a single requireAuth on the
  // /v1/* prefix runs ahead of the composition handler, so any current or
  // future composition route under /v1/ is fenced (N1). A per-path allowlist
  // would fail open when the package adds a route.
  for (const prefix of PRODUCT_MEMORY_MOUNT_PREFIXES) {
    const fence = productApp.routes.find(
      (route) => route.method === 'ALL' && route.path === `${prefix}/v1/*`,
    );
    expect(fence?.handler, prefix).toBe(requireAuth);

    // The fence covers paths MEMORY_PATHS does not list: an unlisted /v1/*
    // probe is refused anonymously (401) and only then 404s authenticated.
    const probe = `${prefix}/v1/row22-unlisted-probe`;
    expect((await unauthenticatedRequest(productApp, 'GET', probe)).status, probe).toBe(401);
    expect((await authenticatedRequest(
      productApp, 'GET', probe, user.sessionToken!,
    )).status, probe).toBe(404);
  }

  // Route coverage (D2): assert on the mounted table, not a test-built copy
  // of the wrapper wiring. For each prefix, every non-ALL route the product
  // app actually serves under that prefix must match ${prefix}/v1/... (inside
  // the fence), and together they must be exactly MEMORY_PATHS. A composition
  // route added outside /v1/, a route the real productMemoryModule stops
  // threading, or a stale MEMORY_PATHS registry fails here.
  for (const prefix of PRODUCT_MEMORY_MOUNT_PREFIXES) {
    const mountedPaths = productApp.routes
      .filter((route) => route.method !== 'ALL' && route.path.startsWith(`${prefix}/`))
      .map((route) => route.path.slice(prefix.length))
      .sort();
    expect(mountedPaths, prefix).toEqual([...MEMORY_PATHS].sort());
    for (const path of mountedPaths) {
      expect(path.startsWith('/v1/'), `${prefix}${path}`).toBe(true);
    }
  }

  // The frozen RC2 receiver table is untouched by the memory projection: both
  // sealed manifest pins hold, all 38 routes are still there and none of them
  // serves the memory namespace.
  expect(RECEIVER_ROUTE_TABLE).toHaveLength(38);
  expect(CONTRACT_MANIFEST_SHA256).toBe('6245d3ae51f601195926bc36600d1097cef30694f3feb01f79f1a7ec9fa17715');
  expect(CONTRACT_MANIFEST_JSON_SHA256).toBe('88823475eca151d908450e4abadcac7b2b60d4b5ea16bae0f590d419fa394565');
  for (const route of RECEIVER_ROUTE_TABLE) {
    expect(route.path).not.toContain('/memory');
  }
});

it('enforces equivalent authentication decisions at both product mounts', async () => {
  const user = await createAuthenticatedUser('editor');

  for (const prefix of PRODUCT_MEMORY_MOUNT_PREFIXES) {
    const anonymousHealth = await unauthenticatedRequest(productApp, 'GET', `${prefix}/v1/health`);
    expect(anonymousHealth.status, prefix).toBe(401);

    const anonymousIngest = await unauthenticatedRequest(
      productApp, 'POST', `${prefix}/v1/session-front/ingest`, ingestBody,
    );
    expect(anonymousIngest.status, prefix).toBe(401);

    const rejectedHealth = await unauthenticatedRequest(
      productApp, 'GET', `${prefix}/v1/health`, undefined,
      { Cookie: 'session=rejected-identity-token' },
    );
    expect(rejectedHealth.status, prefix).toBe(401);

    const acceptedHealth = await authenticatedRequest(
      productApp, 'GET', `${prefix}/v1/health`, user.sessionToken!,
    );
    expect(acceptedHealth.status, prefix).toBe(200);
    const unmandatedIngest = await postIngest(
      `${prefix}/v1/session-front/ingest`, user.sessionToken!,
    );
    expect(unmandatedIngest.status, prefix).toBe(401);
    const acceptedIngest = await postIngest(
      `${prefix}/v1/session-front/ingest`, user.sessionToken!, MEMORY_MANDATE,
    );
    expect(acceptedIngest.status, prefix).toBe(503);
  }
});

it('refuses a validly signed session once revoked, at both product mounts', async () => {
  // N5: beyond malformed tokens, a real session that was validly issued and
  // then revoked must be refused. requireAuth is authentication only (no
  // role gate on the memory fence), so the lowest role stays accepted while
  // its session is live — proven with a guest below.
  const user = await createAuthenticatedUser('editor');
  const guest = await createAuthenticatedUser('guest');
  for (const prefix of PRODUCT_MEMORY_MOUNT_PREFIXES) {
    expect((await authenticatedRequest(
      productApp, 'GET', `${prefix}/v1/health`, user.sessionToken!,
    )).status, prefix).toBe(200);
    expect((await authenticatedRequest(
      productApp, 'GET', `${prefix}/v1/health`, guest.sessionToken!,
    )).status, prefix).toBe(200);
  }

  const validated = await validateSession(user.sessionToken!);
  expect(validated).not.toBeNull();
  await revokeSession(validated!.sessionId);

  for (const prefix of PRODUCT_MEMORY_MOUNT_PREFIXES) {
    expect((await authenticatedRequest(
      productApp, 'GET', `${prefix}/v1/health`, user.sessionToken!,
    )).status, prefix).toBe(401);
    expect((await postIngest(
      `${prefix}/v1/session-front/ingest`, user.sessionToken!,
    )).status, prefix).toBe(401);
  }
});

it('keeps both mounts symmetric and confines the root plugin blast radius', async () => {
  // N2: the mounts remap carries no /memory entry, so the /api/v1 plugin and
  // the root plugin both mount the same module instance at its own namespace
  // through the same mounts map; nothing on the mounts path can add middleware
  // to one mount that the other lacks.
  // D3: one mounts map is handed to both plugin instances, so it is frozen
  // at declaration and neither registration (nor any later code) can mutate
  // it to remap one mount. Both plugins have already registered by import
  // time, so the map must still equal its declared shape exactly.
  expect(Object.isFrozen(PRODUCT_CLUSTER_MESH_MOUNTS)).toBe(true);
  expect(() => {
    (PRODUCT_CLUSTER_MESH_MOUNTS as unknown as Record<string, string>)['/memory'] = '/';
  }).toThrow(TypeError);
  expect({ ...PRODUCT_CLUSTER_MESH_MOUNTS }).toEqual({
    '/session': '/auth', ...ROOT_MOUNT_REMAPS,
  });
  expect(PRODUCT_CLUSTER_MESH_MOUNTS).not.toHaveProperty('/memory');
  const registration = MOUNTED_NAMESPACE_REGISTRY.find(
    (entry) => entry.namespace === '/memory',
  );
  expect(registration?.module).toBe(productMemoryModule);
  // Registry equality stays as the drift alarm beside the mounted-table
  // coverage above (D2). The fence registry includes the `/v1/*` fence
  // path itself: main's mounted-namespace completeness contract registers
  // every router path, fence wildcards included (cf. the resources
  // artifacts fence entry), so authPaths is MEMORY_FENCE_PATHS, while
  // MEMORY_PATHS above stays the composition sub-route coverage list.
  expect(registration?.authPaths).toEqual(MEMORY_FENCE_PATHS);

  // D3: the two mounts share handler identity on the fence — the same
  // requireAuth reference guards /api/v1/memory/v1/* and /memory/v1/*, so
  // the mounts map contributes no divergent middleware to /memory.
  const fenceHandlers = PRODUCT_MEMORY_MOUNT_PREFIXES.map((prefix) =>
    productApp.routes.find(
      (route) => route.method === 'ALL' && route.path === `${prefix}/v1/*`,
    )?.handler);
  expect(fenceHandlers[0]).toBe(requireAuth);
  expect(fenceHandlers[1]).toBe(fenceHandlers[0]);

  // N3 boot path: no non-null session-control dereference remains, so an
  // environment without session control degrades to a 404 projection instead
  // of throwing at import and taking the whole API down. This source grep is
  // a lint-level pin only (D6); the behavioural degraded-boot proof is the
  // next test, which mounts both plugins without a runtime.
  expect(readRepoFile('src', 'app.ts')).not.toContain('sessionControl!');
  const degradedBoot = new Hono();
  expect(() => mountProductMemoryRoot(degradedBoot, undefined)).not.toThrow();
  expect((await degradedBoot.request('/memory/v1/health')).status).toBe(404);

  // N3 blast radius: the root plugin contributes only /memory routes (no '*'
  // middleware, error mapping or 404 handling), and unrelated product routes
  // keep behaving exactly as before.
  const rootOnly = new Hono();
  mountProductMemoryRoot(rootOnly, runtime);
  expect(rootOnly.routes.length).toBeGreaterThan(0);
  for (const route of rootOnly.routes) {
    expect(route.path.startsWith('/memory'), route.path).toBe(true);
  }
  expect((await rootOnly.request('/')).status).toBe(404);
  expect((await rootOnly.request('/row22-unrelated')).status).toBe(404);
  expect((await rootOnly.request('/memory/v1/health')).status).toBe(401);

  const productRoot = await productApp.request('/');
  expect(productRoot.status).toBe(200);
  expect(await productRoot.json()).toMatchObject({ name: 'Sentropic API' });
  expect((await productApp.request('/row22-unrelated')).status).toBe(404);
});

it('confines root error handling and degrades both mounts without a runtime', async () => {
  // N3 blast radius, behaviourally: routes alone cannot see onError/notFound
  // propagation. A host that owns both handlers must keep them after the
  // root plugin mounts, and a memory-internal failure must keep the
  // composition classification instead of falling into the host onError.
  const user = await createAuthenticatedUser('editor');
  const host = new Hono();
  host.onError((_error, c) => c.json({ error: 'host-on-error' }, 500));
  host.notFound((c) => c.json({ error: 'host-not-found' }, 404));
  host.get('/row22-boom', () => { throw new Error('host boom'); });
  mountProductMemoryRoot(host, runtime);

  const boom = await host.request('/row22-boom');
  expect(boom.status).toBe(500);
  expect(await boom.json()).toEqual({ error: 'host-on-error' });
  const unrelated = await host.request('/row22-unrelated');
  expect(unrelated.status).toBe(404);
  expect(await unrelated.json()).toEqual({ error: 'host-not-found' });
  expect((await host.request('/memory/v1/health')).status).toBe(401);
  const degradedIngest = await authenticatedRequest(
    host, 'POST', '/memory/v1/session-front/ingest', user.sessionToken!, ingestBody, MEMORY_MANDATE,
  );
  expect(degradedIngest.status).toBe(503);
  expect(await degradedIngest.json()).toMatchObject({
    error: { code: 'cluster_mesh_memory_degraded', retriable: true },
  });

  // N3 degraded boot: without a runtime both product mounts are dropped —
  // the /api/v1 prefix plugin and the /memory root plugin — and mounting
  // neither throws.
  const degradedBoot = new Hono();
  expect(() => {
    mountProductClusterMeshPrefix(degradedBoot, undefined);
    mountProductMemoryRoot(degradedBoot, undefined);
  }).not.toThrow();
  for (const prefix of PRODUCT_MEMORY_MOUNT_PREFIXES) {
    expect((await degradedBoot.request(`${prefix}/v1/health`)).status, prefix).toBe(404);
    expect((await degradedBoot.request(`${prefix}/v1/session-front/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ingestBody),
    })).status, prefix).toBe(404);
  }

  // D7: the degraded health snapshot is internally consistent. The
  // unavailable generation is a typed constant (not a widened string), and
  // an unrouted boot reports every module disabled instead of an
  // enabled-but-unrouted memory entry. With a live generation the same
  // builder reports the product modules as enabled.
  expect(UNAVAILABLE_CLUSTER_MESH_GENERATION).toEqual({
    generationId: 'cluster-mesh-unavailable', status: 'unavailable',
  });
  const unavailable = buildProductHealthSnapshot(undefined);
  expect(unavailable.generation).toBe(UNAVAILABLE_CLUSTER_MESH_GENERATION);
  expect(unavailable.modules.length).toBeGreaterThan(0);
  for (const entry of unavailable.modules) {
    expect(entry.enabled, entry.namespace).toBe(false);
  }
  expect(unavailable.modules.find((entry) => entry.namespace === '/memory'))
    .toEqual({ namespace: '/memory', enabled: false });
  const live = buildProductHealthSnapshot(runtime.generation);
  expect(live.generation).toBe(runtime.generation);
  expect(live.modules.find((entry) => entry.namespace === '/memory'))
    .toEqual({ namespace: '/memory', enabled: true });
});

it('serves no legacy query-intents route on any mount', async () => {
  // The row 21 composition replaced the legacy shadow adapter: the old route
  // is gone from both mounts and the double-prefix regression stays rejected.
  for (const path of [
    '/api/v1/memory/query-intents',
    '/memory/query-intents',
    '/api/v1/api/v1/memory/query-intents',
  ]) {
    expect((await productApp.request(path, { method: 'POST' })).status, path).toBe(404);
  }
});

it('fails closed on every product write while the namespace is unbacked', async () => {
  // The projection composes the package's explicit degraded mode, which takes
  // no writable port and no outbox capability, so no path reaches a store: the
  // authority gate answers 401, a carried write answers the degraded 503, and
  // a body that is not a plain object is refused 400 before either. Nothing
  // here can answer 2xx.
  const user = await createAuthenticatedUser('editor');
  for (const prefix of PRODUCT_MEMORY_MOUNT_PREFIXES) {
    const path = `${prefix}/v1/session-front/ingest`;
    expect((await postIngest(path, user.sessionToken!)).status, prefix).toBe(401);
    expect((await postIngest(path, user.sessionToken!, MEMORY_MANDATE)).status, prefix).toBe(503);
    const notAnObject = await authenticatedRequest(
      productApp, 'POST', path, user.sessionToken!, [1, 2, 3], MEMORY_MANDATE,
    );
    expect(notAnObject.status, prefix).toBe(400);
    expect(await notAnObject.json()).toEqual({
      error: { code: 'invalid_schema', message: 'ingest body must be a JSON object' },
    });
  }
});

it('keeps the disabled memory preparation off the mesh without a fallback route', async () => {
  // The api route file keeps row 21's composition on its re-export surface.
  // The intentionally disabled preparation reads neither artifact it is handed
  // and mounts nothing; its router refuses with the composition's own message.
  const disabled = createMemoryNamespaceModule({
    enabled: false, port: {} as never, outbox: {} as never,
  });
  expect(() => disabled.createRouter({ context: {} as never, receipts: {} as never }))
    .toThrow(/Cluster Mesh namespace \/memory is disabled/);
  const disabledApp = new Hono().route('/', createClusterMeshPlugin({
    runtime,
    namespaces: [disabled],
  }));
  expect((await disabledApp.request('/memory/v1/health')).status).toBe(404);
  expect((await disabledApp.request('/memory/v1/session-front/ingest', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(ingestBody),
  })).status).toBe(404);
});

// The vitest config aliases the cluster-mesh subpaths to TypeScript source, so
// an import through the bare specifier cannot see the installed package.
// Production code resolves through the installed export map instead: this
// smoke walks the real node_modules link, reads the real manifest, checks it
// against the dependency api/package.json declares, then IMPORTS both memory
// subpaths through their bare package specifiers in a clean child Node
// process (no vitest alias there, and the cluster-mesh topology guard rightly
// refuses a second evaluated copy inside this process) — a dist file with a
// broken import graph fails here.
const installedClusterMeshExport = (subpath: string): {
  entry: string;
  manifest: { name: string; version: string };
} => {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const packageRoot = join(dir, 'node_modules', '@sentropic', 'cluster-mesh');
    const manifestPath = join(packageRoot, 'package.json');
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        name: string;
        version: string;
        exports: Record<string, Record<string, string> | string>;
      };
      const exported = manifest.exports[subpath];
      const target = typeof exported === 'string' ? exported : exported?.import;
      if (typeof target !== 'string') {
        throw new Error(`${subpath} is missing from the installed cluster-mesh export map`);
      }
      return { entry: resolve(packageRoot, target), manifest };
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error('installed @sentropic/cluster-mesh package not found');
    dir = parent;
  }
};

// The installed version must satisfy the range api/package.json declares
// (N6): a stale link or a drifted workspace package fails here instead of
// silently importing. Supports the specifiers this repo uses: file: links
// (installed must equal the linked package's own manifest), exact, ^ and ~.
const installedSatisfiesDeclared = (installedVersion: string, declared: string): boolean => {
  if (declared.startsWith('file:')) {
    const linked = JSON.parse(
      readRepoFile(declared.slice('file:'.length), 'package.json'),
    ) as { version: string };
    return installedVersion === linked.version;
  }
  const parse = (value: string): number[] => value.split('.').map(Number);
  const [major, minor, patch] = parse(installedVersion);
  if (declared.startsWith('^')) {
    const [wantMajor, wantMinor, wantPatch] = parse(declared.slice(1));
    return major === wantMajor
      && (minor! > wantMinor! || (minor === wantMinor && patch! >= wantPatch!));
  }
  if (declared.startsWith('~')) {
    const [wantMajor, wantMinor, wantPatch] = parse(declared.slice(1));
    return major === wantMajor && minor === wantMinor && patch! >= wantPatch!;
  }
  return installedVersion === declared;
};

it('imports the row 21 memory subpaths through the installed package exports', () => {
  const apiManifest = JSON.parse(readRepoFile('package.json')) as {
    dependencies: Record<string, string>;
  };
  const declared = apiManifest.dependencies['@sentropic/cluster-mesh'];
  expect(declared).toBeTruthy();

  for (const subpath of ['./compose/memory', './memory']) {
    const installed = installedClusterMeshExport(subpath);
    expect(installed.manifest.name, subpath).toBe('@sentropic/cluster-mesh');
    expect(
      installedSatisfiesDeclared(installed.manifest.version, declared!),
      `${subpath} installed ${installed.manifest.version} vs declared ${declared}`,
    ).toBe(true);
    expect(installed.entry, subpath).toMatch(/[/\\]dist[/\\]/);
    expect(existsSync(installed.entry), subpath).toBe(true);
  }

  const probe = execFileSync(process.execPath, ['--input-type=module', '--eval', `
    import { createDegradedMemoryNamespaceModule, createMemoryNamespaceModule } from '@sentropic/cluster-mesh/compose/memory';
    import { ClusterMeshMemoryDegradedError } from '@sentropic/cluster-mesh/memory';
    const authenticate = async (_c, next) => next();
    const degraded = createDegradedMemoryNamespaceModule({ authenticate });
    const router = degraded.createRouter({ context: {}, receipts: {} });
    const paths = router.routes.filter((route) => route.method !== 'ALL').map((route) => route.path).sort();
    const fence = router.routes.filter((route) => route.method === 'ALL').map((route) => route.path);
    const port = {
      status: () => ({}), refreshHealth: async () => ({}),
      ingestSessionTurn: async () => ({}), writeRecords: async () => ({}),
    };
    const disabled = createMemoryNamespaceModule({ enabled: false, port });
    let disabledRefusal = null;
    try {
      disabled.createRouter({ context: {}, receipts: {} });
    } catch (error) {
      disabledRefusal = error.message;
    }
    let enabledRefusal = null;
    try {
      createMemoryNamespaceModule({ enabled: true, port });
    } catch (error) {
      enabledRefusal = error.message;
    }
    const refusal = new ClusterMeshMemoryDegradedError('probe');
    console.log(JSON.stringify({
      namespace: degraded.namespace,
      enabled: degraded.enabled,
      paths,
      fence,
      disabledRefusal,
      enabledRefusal,
      degraded: {
        name: refusal.name, code: refusal.code,
        retriable: refusal.retriable, message: refusal.message,
      },
    }));
  `], { encoding: 'utf8', cwd: apiRoot, timeout: 30_000 });
  const result = JSON.parse(probe.trim().split('\n').at(-1)!) as {
    namespace: string;
    enabled: boolean;
    paths: readonly string[];
    fence: readonly string[];
    disabledRefusal: string | null;
    enabledRefusal: string | null;
    degraded: { name: string; code: string; retriable: boolean; message: string };
  };
  expect(result.namespace).toBe('/memory');
  expect(result.enabled).toBe(true);
  // Cross-package route parity: the INSTALLED degraded composition mounts
  // exactly the api projection's route-coverage registry, so a route added to,
  // removed from or moved inside @sentropic/cluster-mesh/compose/memory fails
  // here instead of drifting silently between the packages.
  expect(result.paths).toEqual([...MEMORY_PATHS].sort());
  expect(result.fence).toEqual(['/v1/*']);
  // Row 21's enabled composition mounts only over the storage kernel's atomic
  // neutral-outbox capability, re-checked against the artifact the access port
  // was constructed with, so a kernel-less port is refused outright — the
  // reason the api projection mounts the degraded mode. The intentionally
  // disabled preparation refuses with its own message, asserted rather than
  // swallowed.
  expect(result.disabledRefusal).toMatch(/Cluster Mesh namespace \/memory is disabled/);
  expect(result.enabledRefusal).toMatch(/refuses to compose/);
  // The product write path classifies on this exact shape (503 +
  // cluster_mesh_memory_degraded + retriable), so pin the installed
  // error's fields, not merely that an Error subclass is an Error.
  expect(result.degraded).toEqual({
    name: 'ClusterMeshMemoryDegradedError',
    code: 'cluster_mesh_memory_degraded',
    retriable: true,
    message: 'probe',
  });
});

it('scopes the session cookie and the public proxy contract to the /memory root mount', async () => {
  // N4: auth is cookie-based and /memory sits at the origin root, outside
  // /api. A session cookie scoped Path=/api would pass every injected-header
  // test above yet never be sent by a browser to /memory/*. Pin the cookie
  // on the wire instead of through the serializer: a real magic-link login
  // on the product app must Set-Cookie a host-only, HttpOnly, SameSite=Lax,
  // Path=/ session cookie, and that exact cookie must then reach both
  // memory mounts. Secure is environment-shaped (set only in production).
  const user = await createAuthenticatedUser('editor');
  const magicToken = randomUUID();
  await createCmMagicLink({
    email: user.email,
    tokenHash: sha256Hex(magicToken),
    now: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  });
  const login = await productApp.request('/api/v1/auth/magic-link/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: magicToken }),
  });
  expect(login.status).toBe(200);
  const sessionCookie = login.headers.getSetCookie()
    .find((cookie) => cookie.startsWith('session='));
  expect(sessionCookie, 'login Set-Cookie').toBeDefined();
  const attributes = sessionCookie!.split(';').map((part) => part.trim());
  expect(attributes).toContain('HttpOnly');
  expect(attributes).toContain('SameSite=Lax');
  expect(attributes).toContain('Path=/');
  expect(attributes.some((part) => part.startsWith('Domain='))).toBe(false);
  expect(attributes.includes('Secure')).toBe(process.env.NODE_ENV === 'production');
  expect(attributes).toContainEqual(expect.stringMatching(/^Max-Age=[1-9]\d*$/));
  const wireCookie = sessionCookie!.split(';')[0]!;
  for (const prefix of PRODUCT_MEMORY_MOUNT_PREFIXES) {
    const reached = await productApp.request(`${prefix}/v1/health`, {
      headers: { cookie: wireCookie },
    });
    expect(reached.status, prefix).toBe(200);
  }

  // The api half of the public-proxy contract, asserted with no ui tree in
  // reach (the toolbox image carries no ui sources): the /memory root mount is
  // served by the api itself, so the request our public origin forwards — one
  // proxy hop that appends the peer it saw to X-Forwarded-For and sets
  // X-Real-IP/X-Forwarded-Proto — must reach the same module, and those
  // caller-visible headers must never become an authentication input.
  // The proxy's own location block is asserted where ui/nginx is in the tree:
  // ui/tests/nginx-protected-resource.test.ts.
  const forwarded = {
    'x-real-ip': '203.0.113.7',
    'x-forwarded-for': '1.2.3.4, 203.0.113.7',
    'x-forwarded-proto': 'https',
    host: 'sentropic.test',
  };
  for (const prefix of PRODUCT_MEMORY_MOUNT_PREFIXES) {
    const forwardedWithSession = await productApp.request(`${prefix}/v1/health`, {
      headers: { ...forwarded, cookie: wireCookie },
    });
    expect(forwardedWithSession.status, prefix).toBe(200);
    const forwardedAnonymous = await productApp.request(`${prefix}/v1/health`, {
      headers: forwarded,
    });
    expect(forwardedAnonymous.status, prefix).toBe(401);
  }

  // The api reads forwarded headers in one place, resolveClientIp, which keeps
  // only the entry our own proxy appended: the caller-prepended prefix cannot
  // become its key. Exact hop arithmetic under both trusted-proxy modes is
  // pinned in api/tests/unit/client-ip.test.ts.
  const clientIpProbe = new Hono();
  clientIpProbe.get('/client-ip', (context) => context.text(resolveClientIp(context)));
  const resolvedIp = await (await clientIpProbe.request('/client-ip', { headers: forwarded }))
    .text();
  expect(resolvedIp).not.toBe('1.2.3.4');
});

it('keeps canonical memory persistence outside the application module', () => {
  const source = readRepoFile('src', 'routes', 'namespaces', 'memory.ts');
  expect(source).not.toMatch(/from ['\"][^'\"]*(?:db|schema|storage|persistence)[^'\"]*['\"]/);
  expect(source).not.toMatch(/\bnew (?:Map|Set)\b|\b(?:writeFile|appendFile)\b/);
});

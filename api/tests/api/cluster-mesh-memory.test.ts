import { readFileSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';

import { app as productApp } from '../../src/app';
import { requireAuth } from '../../src/middleware/auth';
import { MEMORY_PATHS } from '../../src/routes/namespaces/memory';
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

const postIngest = (path: string, sessionToken: string) =>
  authenticatedRequest(productApp, 'POST', path, sessionToken, ingestBody);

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

  const ingestBodies = await Promise.all(PRODUCT_MEMORY_MOUNT_PREFIXES.map(async (prefix) => {
    const response = await postIngest(`${prefix}/v1/session-front/ingest`, user.sessionToken!);
    expect(response.status, prefix).toBe(503);
    return response.json();
  }));
  expect(ingestBodies[1]).toEqual(ingestBodies[0]);
  expect(ingestBodies[0]).toMatchObject({
    error: { code: 'cluster_mesh_memory_degraded', retriable: true },
  });

  // Both mounts share one auth fence: every product memory path runs the same
  // requireAuth middleware ahead of the composition handler.
  for (const prefix of PRODUCT_MEMORY_MOUNT_PREFIXES) {
    const fences = MEMORY_PATHS.map((path) => productApp.routes.find(
      (route) => route.method === 'ALL' && route.path === `${prefix}${path}`,
    ));
    expect(fences.map((fence) => fence?.handler), prefix).toEqual(
      MEMORY_PATHS.map(() => requireAuth),
    );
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
    const acceptedIngest = await postIngest(
      `${prefix}/v1/session-front/ingest`, user.sessionToken!,
    );
    expect(acceptedIngest.status, prefix).toBe(503);
  }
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

it('keeps canonical memory persistence outside the application module', () => {
  const source = readFileSync('src/routes/namespaces/memory.ts', 'utf8');
  expect(source).not.toMatch(/from ['\"][^'\"]*(?:db|schema|storage|persistence)[^'\"]*['\"]/);
  expect(source).not.toMatch(/\bnew (?:Map|Set)\b|\b(?:writeFile|appendFile)\b/);
});

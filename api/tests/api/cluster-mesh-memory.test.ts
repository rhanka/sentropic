import { readFileSync } from 'node:fs';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import type {
  ClusterMeshMemoryHealthStatus,
  MemoryAccessPort,
  SessionFrontIngestInput,
  SessionFrontIngestReceipt,
} from '@sentropic/cluster-mesh/memory';
import type { VerifiedInvocationContext } from '@sentropic/contracts';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';

import { app as productApp } from '../../src/app';
import { createMemoryNamespaceModule } from '../../src/routes/namespaces/memory';
import {
  CONTRACT_MANIFEST_JSON_SHA256,
  CONTRACT_MANIFEST_SHA256,
  RECEIVER_ROUTE_TABLE,
} from '../../src/routes/session-content/route-table';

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

// A healthy in-process port. The projection cases prove route wiring, not the
// storage contract (covered by the cluster-mesh access-port suite), so the
// double serves canned health and ingest results.
const healthyStatus: ClusterMeshMemoryHealthStatus = {
  state: 'healthy',
  mode: 'embedded-local',
  userVisibleBanner: null,
  pendingOutboxUnits: 0,
  localFenceId: 'test-memory-fence',
};

const healthyPort: MemoryAccessPort = {
  status: () => healthyStatus,
  refreshHealth: async () => healthyStatus,
  ingestSessionTurn: async (input: SessionFrontIngestInput): Promise<SessionFrontIngestReceipt> => ({
    commitId: 'commit-1',
    journalCursor: 'cursor-1',
    citation: input.citation,
    degraded: false,
    pendingOutboxUnits: 0,
  }),
  writeRecords: async () => {
    throw new Error('writeRecords is not part of the /memory/v1 HTTP projection');
  },
};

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

const postIngest = (path: string, app: Hono) => app.request(path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(ingestBody),
});

it('/api/v1/memory/v1/* and /memory/v1/* are both projected, and the 38-route receiver table is untouched', async () => {
  // Direct mesh projection: the composition mounted at its own namespace root.
  const meshApp = new Hono().route('/', createClusterMeshPlugin({
    runtime,
    namespaces: [createMemoryNamespaceModule({ enabled: true, port: healthyPort })],
  }));

  const health = await meshApp.request('/memory/v1/health');
  expect(health.status).toBe(200);
  await expect(health.json()).resolves.toEqual(healthyStatus);

  const ingest = await postIngest('/memory/v1/session-front/ingest', meshApp);
  expect(ingest.status).toBe(200);
  await expect(ingest.json()).resolves.toEqual({
    ok: true,
    commitId: 'commit-1',
    journalCursor: 'cursor-1',
    citation: ingestBody.citation,
    degraded: false,
    pendingOutboxUnits: 0,
  });

  // Product projection: the same composition served under /api/v1 by the
  // product app. No memory backend is bound in this deployment yet, so the
  // health route reports the D17 degraded state with a banner and ingest
  // fails closed.
  const productHealth = await productApp.request('/api/v1/memory/v1/health');
  expect(productHealth.status).toBe(200);
  const productStatus = await productHealth.json();
  expect(productStatus.state).toBe('degraded');
  expect(productStatus.userVisibleBanner).toEqual(expect.any(String));

  const productIngest = await postIngest('/api/v1/memory/v1/session-front/ingest', productApp);
  expect(productIngest.status).toBe(503);
  await expect(productIngest.json()).resolves.toMatchObject({
    error: { code: 'cluster_mesh_memory_degraded', retriable: true },
  });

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

it('keeps the disabled memory composition off the mesh without a fallback route', async () => {
  const disabledApp = new Hono().route('/', createClusterMeshPlugin({
    runtime,
    namespaces: [createMemoryNamespaceModule({ enabled: false, port: healthyPort })],
  }));
  expect((await disabledApp.request('/memory/v1/health')).status).toBe(404);
  expect((await postIngest('/memory/v1/session-front/ingest', disabledApp)).status).toBe(404);
});

it('keeps canonical memory persistence outside the application module', () => {
  const source = readFileSync('src/routes/namespaces/memory.ts', 'utf8');
  expect(source).not.toMatch(/from ['"][^'"]*(?:db|schema|storage|persistence)[^'"]*['"]/);
  expect(source).not.toMatch(/\bnew (?:Map|Set)\b|\b(?:writeFile|appendFile)\b/);
});

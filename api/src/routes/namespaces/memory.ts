// Row 22 (6A-S1d): the api projection of /memory. The namespace composition is
// owned by @sentropic/cluster-mesh/compose/memory (row 21); this file binds the
// product module and re-exports that composition for api consumers, so the api
// imports no legacy memory port. No memory storage backend is bound in this
// deployment yet (plan/10 rows 23/24 wire the registry dispatch and the
// transports), so the product port serves the D17 degraded state with a banner
// and fails closed on every write.
import type { ClusterMeshHonoNamespaceModule } from '@sentropic/cluster-mesh';
import {
  createMemoryNamespaceModule,
  type MemoryNamespaceOptions,
} from '@sentropic/cluster-mesh/compose/memory';
import {
  ClusterMeshMemoryDegradedError,
  type ClusterMeshMemoryHealthStatus,
  type DomainBlindRecordEnvelope,
  type MemoryAccessPort,
  type MemoryWriteReceipt,
  type SessionFrontIngestInput,
  type SessionFrontIngestReceipt,
} from '@sentropic/cluster-mesh/memory';
import { Hono } from 'hono';

import { requireAuth } from '../../middleware/auth';

export { createMemoryNamespaceModule };
export type { MemoryNamespaceOptions };

/** Sub-routes the /memory namespace serves through the composition. */
export const MEMORY_PATHS = ['/v1/health', '/v1/session-front/ingest'] as const;

/**
 * Fence registry mounted-namespace completeness reads: the requireAuth
 * fence path itself (`/v1/*`) plus every composition sub-route, the same
 * shape as the resources `ALL /resources/artifacts/*` fence entry.
 */
export const MEMORY_FENCE_PATHS = ['/v1/*', ...MEMORY_PATHS] as const;

const DEGRADED_MEMORY_BANNER
  = '[DEGRADED MEMORY] the memory backend is not bound in this deployment yet';

const degradedStatus = (): ClusterMeshMemoryHealthStatus => ({
  state: 'degraded',
  mode: 'external-host',
  degradedReason: 'remote_unreachable',
  userVisibleBanner: DEGRADED_MEMORY_BANNER,
  pendingOutboxUnits: 0,
  localFenceId: 'api-product-memory',
});

const refuseMemoryWrite = (): Promise<never> =>
  Promise.reject(new ClusterMeshMemoryDegradedError(DEGRADED_MEMORY_BANNER));

// Truthful product port: the projection serves the degraded state; it never
// fakes a store. Health reads report the degraded truth; every write fails
// closed. Rows 23/24/28 replace it with the bound memory backend.
// refreshHealth is a documented no-op until rows 23/24 bind the backend: it
// returns the cached degraded truth and probes nothing, so a client polling
// it for recovery can never observe a transition yet.
export const productMemoryPort: MemoryAccessPort = {
  status: degradedStatus,
  refreshHealth: async () => degradedStatus(),
  ingestSessionTurn: (_input: SessionFrontIngestInput): Promise<SessionFrontIngestReceipt> =>
    refuseMemoryWrite(),
  writeRecords: (_envelopes: readonly DomainBlindRecordEnvelope[]): Promise<MemoryWriteReceipt> =>
    refuseMemoryWrite(),
};

// Product exposure serves the degraded truth under /api/v1/memory/v1/* and at
// the direct mesh root /memory/v1/*: one composition module, two mounts. The
// row 21 composition is transport-agnostic, so the api projection owns the
// HTTP fence — one requireAuth on the /v1/* prefix runs ahead of the
// composition handler on both mounts, so any current or future composition
// route under /v1/ is fenced. A per-path allowlist would fail open when the
// separately versioned package adds a route; MEMORY_PATHS stays the
// route-coverage registry the tests check against the inner router, and
// MEMORY_FENCE_PATHS (fence path included) is the mounted-namespace fence
// registry. The fence is '/v1/*', not '*', so the legacy
// /memory/query-intents canary still 404s instead of 401ing.
export const productMemoryModule: ClusterMeshHonoNamespaceModule = {
  namespace: '/memory',
  enabled: true,
  createRouter(input) {
    const router = new Hono();
    router.use('/v1/*', requireAuth);
    router.route('/', createMemoryNamespaceModule({
      enabled: true,
      port: productMemoryPort,
    }).createRouter(input));
    return router;
  },
};

// Row 22 (6A-S1d): the api projection of /memory. The namespace composition is
// owned by @sentropic/cluster-mesh/compose/memory (row 21). No memory storage
// backend is bound in this deployment yet (plan/10 rows 23/24/28 wire the
// registry dispatch, the transports and the production kernels), so the product
// port serves the D17 degraded state with a banner and fails closed on every
// write.
//
// Row 21's enabled composition refuses to mount without the storage kernel's
// atomic neutral-outbox capability, and accepts only the artifact the access
// port was constructed with (compose/memory.ts requireAtomicOutboxCapability,
// then the capability provenance check). A kernel-less host such as the api can
// present neither, and a fabricated artifact would claim outbox support this
// deployment does not have, so this file composes nothing it cannot back: the
// projection serves the degraded /memory surface itself and leaves the enabled
// composition to the deployment that binds the kernel. Rows 23/24/28 replace
// this degraded surface with that composition once the kernel and its loaders
// are wired.
import type { ClusterMeshHonoNamespaceModule } from '@sentropic/cluster-mesh';
import {
  ClusterMeshMemoryDegradedError,
  type ClusterMeshMemoryHealthStatus,
  type DomainBlindRecordEnvelope,
  type MemoryWriteReceipt,
  type SessionFrontIngestInput,
  type SessionFrontIngestReceipt,
} from '@sentropic/cluster-mesh/memory';
import { Hono } from 'hono';

import { requireAuth } from '../../middleware/auth';

/** Sub-routes the /memory namespace serves: the projection's route-coverage
 * registry. */
export const MEMORY_PATHS = ['/v1/health', '/v1/session-front/ingest'] as const;

/**
 * Fence registry mounted-namespace completeness reads: the requireAuth
 * fence path itself (`/v1/*`) plus every projected sub-route, the same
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
// fakes a store, and it never presents the storage kernel's outbox capability —
// the construction artifact row 21 requires. Health reads report the degraded
// truth; every write fails closed. Rows 23/24/28 replace it with the bound
// memory backend and the port the kernel backs.
// refreshHealth is a documented no-op until rows 23/24 bind the backend: it
// returns the cached degraded truth and probes nothing, so a client polling
// it for recovery can never observe a transition yet.
/** The read and write surface a kernel-less deployment can honestly serve: the
 * row 21 port's operations without the authority carrier and outbox artifact a
 * bound kernel supplies. A real `MemoryAccessPort` satisfies it (extra
 * parameters are assignable), so a bound deployment swaps one in unchanged. */
export interface ProductMemoryPort {
  status(): ClusterMeshMemoryHealthStatus;
  refreshHealth(): Promise<ClusterMeshMemoryHealthStatus>;
  ingestSessionTurn(input: SessionFrontIngestInput): Promise<SessionFrontIngestReceipt>;
  writeRecords(envelopes: readonly DomainBlindRecordEnvelope[]): Promise<MemoryWriteReceipt>;
}

export const productMemoryPort: ProductMemoryPort = {
  status: degradedStatus,
  refreshHealth: async () => degradedStatus(),
  ingestSessionTurn: (_input: SessionFrontIngestInput): Promise<SessionFrontIngestReceipt> =>
    refuseMemoryWrite(),
  writeRecords: (_envelopes: readonly DomainBlindRecordEnvelope[]): Promise<MemoryWriteReceipt> =>
    refuseMemoryWrite(),
};

// Product exposure serves the degraded truth under /api/v1/memory/v1/* and at
// the direct mesh root /memory/v1/*: one module, two mounts, one HTTP fence —
// a single requireAuth on the /v1/* prefix runs ahead of the handlers on both
// mounts, so any current or future route under /v1/ is fenced. A per-path
// allowlist would fail open when a route is added; MEMORY_PATHS stays the
// route-coverage registry the tests check against the mounted table, and
// MEMORY_FENCE_PATHS (fence path included) is the mounted-namespace fence
// registry. The fence is '/v1/*', not '*', so the legacy
// /memory/query-intents canary still 404s instead of 401ing.
export const productMemoryModule: ClusterMeshHonoNamespaceModule = {
  namespace: '/memory',
  enabled: true,
  createRouter() {
    const router = new Hono();
    router.use('/v1/*', requireAuth);
    router.get('/v1/health', (c) => c.json(productMemoryPort.status()));
    router.post('/v1/session-front/ingest', async (c) => {
      let input: unknown;
      try {
        input = await c.req.json();
      } catch {
        return c.json({ error: { code: 'invalid_schema', message: 'ingest body must be a JSON object' } }, 400);
      }
      // Degraded truth: no write reaches a store, so there is nothing a mandate
      // carrier could authorize here. The refusal keeps the row 21
      // classification a degraded port produces; a bound deployment gets the
      // mandate gate back with the enabled composition itself.
      try {
        const receipt = await productMemoryPort.ingestSessionTurn(input as SessionFrontIngestInput);
        return c.json({ ok: true, ...receipt }, 200);
      } catch (error) {
        if (error instanceof ClusterMeshMemoryDegradedError) {
          return c.json({ error: { code: error.code, message: error.message, retriable: true } }, 503);
        }
        return c.json({ error: { code: 'memory_store_unavailable', message: 'memory store refused the request', retriable: false } }, 503);
      }
    });
    return router;
  },
};

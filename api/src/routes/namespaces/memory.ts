// Row 22 (6A-S1d): the api projection of /memory. The namespace composition,
// its canonical route table and its degraded error shape are owned by
// @sentropic/cluster-mesh/compose/memory (row 21); this file mounts that
// composition behind the product auth fence and adds nothing else.
//
// No memory storage kernel is bound in this deployment yet (rows 23/24/28 wire
// the registry dispatch, the transports and the production kernels), so the
// projection mounts the package's explicit degraded, unbacked mode: it takes no
// writable port and no scope-outbox-v1 capability, exposes no successful write
// path, and runs row 21's authority gate ahead of its 503 refusal, so binding a
// kernel later never turns a 503 into a 401 for the same request. The enabled
// composition stays on this file's re-export surface, unfaked, for that swap.
import type { ClusterMeshHonoNamespaceModule } from '@sentropic/cluster-mesh';
import { createDegradedMemoryNamespaceModule } from '@sentropic/cluster-mesh/compose/memory';

import { requireAuth } from '../../middleware/auth';

export { createMemoryNamespaceModule } from '@sentropic/cluster-mesh/compose/memory';

/** Sub-routes the /memory namespace serves: the projection's route-coverage
 * registry. It is a second statement of the package's canonical table, and the
 * installed-package parity assertion in the row-22 suite holds the two equal. */
export const MEMORY_PATHS = ['/v1/health', '/v1/session-front/ingest'] as const;

/**
 * Fence registry mounted-namespace completeness reads: the requireAuth
 * fence path itself (`/v1/*`) plus every projected sub-route, the same
 * shape as the resources `ALL /resources/artifacts/*` fence entry.
 */
export const MEMORY_FENCE_PATHS = ['/v1/*', ...MEMORY_PATHS] as const;

// Product exposure serves the degraded truth under /api/v1/memory/v1/* and at
// the direct mesh root /memory/v1/*: one module, two mounts, one HTTP fence —
// the composition applies requireAuth once on the /v1/* prefix, ahead of every
// handler on both mounts. A per-path allowlist would fail open when a route is
// added; MEMORY_PATHS stays the route-coverage registry the tests check against
// the mounted table, and MEMORY_FENCE_PATHS (fence path included) is the
// mounted-namespace fence registry. The fence is '/v1/*', not '*', so the
// legacy /memory/query-intents canary still 404s instead of 401ing.
export const productMemoryModule: ClusterMeshHonoNamespaceModule
  = createDegradedMemoryNamespaceModule({ authenticate: requireAuth });

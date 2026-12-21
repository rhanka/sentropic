import '../modules/topology-guard.js';
import type { VerifiedInvocationContextPort } from '@sentropic/contracts';
import type { InvocationReceiptPort } from '@sentropic/events';
import type { Hono } from 'hono';
import type { ClusterMeshHonoNamespaceModule } from '../hono/plugin.js';
import { disabledNamespaceModule } from './disabled.js';

export interface PagesRouterInput {
  readonly context: VerifiedInvocationContextPort;
  readonly receipts: InvocationReceiptPort;
}

export interface PagesNamespaceOptions {
  readonly enabled: boolean;
  /** Host-injected Pages router factory; not invoked for a disabled namespace. */
  readonly createRouter: (input: PagesRouterInput) => Hono;
}

/**
 * Prepare the `/pages` namespace at composition startup. Pages is a
 * first-party in-process feature, so preparation resolves no external
 * provider: a disabled namespace returns the unmounted module without
 * touching the host factory, and an enabled factory runs only when
 * `createClusterMeshPlugin` builds routers. The dedicated Pages deployment
 * mounts the result at `/`, preserving public URLs (design section 3.1).
 */
export function createPagesNamespaceModule(options: PagesNamespaceOptions): ClusterMeshHonoNamespaceModule {
  if (!options.enabled) return disabledNamespaceModule('/pages');
  return {
    namespace: '/pages',
    enabled: true,
    createRouter: ({ context, receipts }) => options.createRouter({ context, receipts }),
  };
}

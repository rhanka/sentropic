// Row 21 (6A-S1c): the /memory namespace module (MCP-L6). Registers /v1/*
// inside the '/memory' namespace — health status (D17) and the session-front
// ingest seam — over the R12 access port. The intentionally disabled
// preparation keeps the existing 404 behavior through compose/disabled.
//
// Scope note: this module performs input validation and error classification
// only. Transport/host invocation authentication and signed H2A mandate
// verification on the /memory path are wired by plan/10 rows 23/24 (and the
// session-front routes of row 28); per the spec, mandateEnvelope is optional on
// raw session ingress. This module does not claim that verification.
import '../modules/topology-guard.js';
import { Hono } from 'hono';
import type { ClusterMeshHonoNamespaceModule } from '../hono/plugin.js';
import { disabledNamespaceModule } from './disabled.js';
import {
  ClusterMeshMemoryDegradedError,
  MemoryAccessInputError,
  MemoryCommitGuardError,
  type MemoryAccessPort,
  type SessionFrontIngestInput,
} from '../memory/access-port.js';

export interface MemoryNamespaceOptions {
  readonly enabled: boolean;
  readonly port: MemoryAccessPort;
}

export const createMemoryNamespaceModule = (
  options: MemoryNamespaceOptions,
): ClusterMeshHonoNamespaceModule => {
  if (!options.enabled) return disabledNamespaceModule('/memory');
  const port = options.port;
  return {
    namespace: '/memory',
    enabled: true,
    createRouter: () => {
      const router = new Hono();
      // Cached status only: zero periodic polling and zero blocking network
      // calls on the health path (D17); the host refreshes on demand.
      router.get('/v1/health', (c) => c.json(port.status()));
      router.post('/v1/session-front/ingest', async (c) => {
        let input: unknown;
        try {
          input = await c.req.json();
        } catch {
          return c.json({ error: { code: 'invalid_schema', message: 'ingest body must be a JSON object' } }, 400);
        }
        try {
          const receipt = await port.ingestSessionTurn(input as SessionFrontIngestInput);
          return c.json({ ok: true, ...receipt }, 200);
        } catch (error) {
          // Explicit fail-closed classification: input refusals are permanent
          // (400), a degraded-store fault is retriable (503), a transactional
          // guard conflict is permanent (409), anything else is a store
          // failure that is not retriable.
          if (error instanceof MemoryAccessInputError) {
            return c.json({ error: { code: error.code, message: error.message, retriable: false } }, 400);
          }
          if (error instanceof ClusterMeshMemoryDegradedError) {
            return c.json({ error: { code: error.code, message: error.message, retriable: true } }, 503);
          }
          if (error instanceof MemoryCommitGuardError) {
            return c.json({ error: { code: error.code, message: error.message, retriable: false } }, 409);
          }
          return c.json({ error: { code: 'memory_store_unavailable', message: 'memory store refused the request', retriable: false } }, 503);
        }
      });
      return router;
    },
  };
};

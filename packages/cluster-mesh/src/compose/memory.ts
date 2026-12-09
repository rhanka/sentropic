// Row 21 (6A-S1c): the /memory namespace module (MCP-L6). Registers /v1/*
// inside the '/memory' namespace — health status (D17) and the session-front
// ingest seam — over the R12 access port. The intentionally disabled
// preparation keeps the existing 404 behavior through compose/disabled.
//
// Composition contract (fail closed as shipped):
// - Atomic neutral-outbox capability: the enabled module refuses to compose
//   unless the caller presents the storage kernel's scope-outbox-v1 capability
//   (the bound runtime's capability() artifact, matched against the kernel's
//   own advertised claim). A test adapter never substitutes for it here; the
//   port-level contract is exercised on the real fenced kernel in the row's
//   own suite, and rows 22/28 wire the production kernels and loaders.
// - Verified authority: every write on the enabled public router requires the
//   X-Sentropic-H2A-Mandate carrier, which the access port itself verifies
//   cryptographically with the row-20 mandate verifier and its trust root.
//   Without a verified authority the write is refused (401); this module
//   never trusts caller-supplied mandate data alone.
import '../modules/topology-guard.js';
import { Hono } from 'hono';
import type { ClusterMeshHonoNamespaceModule } from '../hono/plugin.js';
import { disabledNamespaceModule } from './disabled.js';
import { sqliteProfileClaims } from '../storage/sqlite/index.js';
import { H2A_MANDATE_HEADER, readH2AMandateCarrier } from '../runtime/h2a-mandate-verifier.js';
import {
  ClusterMeshMemoryDegradedError,
  MemoryAccessInputError,
  MemoryAccessUnauthorizedError,
  MemoryCommitGuardError,
  MemorySessionDbError,
  MemoryStorePermanentError,
  type AtomicNeutralOutboxCapability,
  type MemoryAccessPort,
  type SessionFrontIngestInput,
} from '../memory/access-port.js';

export type { AtomicNeutralOutboxCapability } from '../memory/access-port.js';

export interface MemoryNamespaceOptions {
  readonly enabled: boolean;
  readonly port: MemoryAccessPort;
  readonly outbox: AtomicNeutralOutboxCapability;
}

/** Fail-closed check that the presented capability is the storage kernel's own
 * scope-outbox-v1 claim with its bound profile ports. */
const requireAtomicOutboxCapability = (outbox: AtomicNeutralOutboxCapability): void => {
  const claim = sqliteProfileClaims('engram-memory', true).find((entry) => entry.profile === 'scope-outbox-v1');
  const isKernelCapability = claim !== undefined
    && outbox !== null && typeof outbox === 'object'
    && outbox.profile === 'scope-outbox-v1'
    && outbox.version === claim.version
    && outbox.digest === claim.digest
    && outbox.port !== null && typeof outbox.port === 'object'
    && Object.values(outbox.port).length > 0
    && Object.values(outbox.port).every((entry) => typeof entry === 'function');
  if (!isKernelCapability) {
    throw new Error(
      'createMemoryNamespaceModule refuses to compose without the storage kernel atomic neutral-outbox capability (scope-outbox-v1)',
    );
  }
};

export const createMemoryNamespaceModule = (
  options: MemoryNamespaceOptions,
): ClusterMeshHonoNamespaceModule => {
  if (!options.enabled) return disabledNamespaceModule('/memory');
  const port = options.port;
  requireAtomicOutboxCapability(options.outbox);
  // B2: composition accepts only the identical capability artifact the port
  // was constructed with — a structurally valid claim from another runtime
  // never substitutes for the port's bound provenance.
  if (options.outbox !== port.outboxCapability) {
    throw new Error(
      'createMemoryNamespaceModule refuses to compose: outbox capability is not the artifact the access port was constructed with (capability provenance mismatch)',
    );
  }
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
        // B1: the enabled public router executes no write without a verified
        // authority — the carrier is read here and verified by the port.
        const carrier = readH2AMandateCarrier({ header: c.req.header(H2A_MANDATE_HEADER) });
        if (!carrier.ok) {
          return c.json({
            error: { code: carrier.code, message: carrier.reason, retriable: false },
          }, 401);
        }
        try {
          const receipt = await port.ingestSessionTurn(input as SessionFrontIngestInput, { carrier: carrier.carrier });
          return c.json({ ok: true, ...receipt }, 200);
        } catch (error) {
          // Explicit fail-closed classification: input refusals are permanent
          // (400), an unverified authority is permanent (401), a transient
          // degraded-store fault is retriable (503), a transactional guard
          // conflict is permanent (409), and any other store or session-db
          // failure is permanent (503) — never a generic 500.
          if (error instanceof MemoryAccessInputError) {
            return c.json({ error: { code: error.code, message: error.message, retriable: false } }, 400);
          }
          if (error instanceof MemoryAccessUnauthorizedError) {
            return c.json({ error: { code: error.code, message: error.message, retriable: false } }, 401);
          }
          if (error instanceof ClusterMeshMemoryDegradedError) {
            return c.json({ error: { code: error.code, message: error.message, retriable: true } }, 503);
          }
          if (error instanceof MemoryCommitGuardError) {
            return c.json({ error: { code: error.code, message: error.message, retriable: false } }, 409);
          }
          if (error instanceof MemorySessionDbError) {
            return c.json({ error: { code: error.code, message: error.message, retriable: false } }, 503);
          }
          if (error instanceof MemoryStorePermanentError) {
            return c.json({ error: { code: error.code, message: error.message, retriable: false } }, 503);
          }
          return c.json({ error: { code: 'memory_store_unavailable', message: 'memory store refused the request', retriable: false } }, 503);
        }
      });
      return router;
    },
  };
};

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
//   never trusts caller-supplied mandate data alone. The verified mandate must
//   be scoped to the port's workspace, and a citation ingest also needs the
//   workspace opt-in, exactly as the journal does.
// - Degraded, unbacked mode: createDegradedMemoryNamespaceModule mounts the
//   same canonical route table for a host that binds no storage kernel — no
//   writable port, no capability, no successful write path — and keeps the
//   authority gate ahead of its 503 refusal, so binding a kernel later never
//   turns that 503 into a 401.
import '../modules/topology-guard.js';
import { Hono, type MiddlewareHandler } from 'hono';
import type { ClusterMeshHonoNamespaceModule } from '../hono/plugin.js';
import { disabledNamespaceModule } from './disabled.js';
import { sqliteProfileClaims } from '../storage/sqlite/index.js';
import { pgProfileClaims } from '../storage/postgres/profiles.js';
import { H2A_MANDATE_HEADER, readH2AMandateCarrier } from '../runtime/h2a-mandate-verifier.js';
import {
  ClusterMeshMemoryDegradedError,
  MemoryAccessInputError,
  MemoryAccessUnauthorizedError,
  MemoryCommitGuardError,
  MemorySessionDbError,
  MemoryStorePermanentError,
  MemoryWorkspaceNotEnrolledError,
  SessionCallerMismatchError,
  type AtomicNeutralOutboxCapability,
  type ClusterMeshMemoryHealthStatus,
  type MemoryAccessPort,
  type SessionFrontIngestInput,
} from '../memory/access-port.js';
import {
  composeMemoryService, isSessionEventEnvelope, MemoryJournalConflictError, MemoryJournalDisabledError,
  type MemoryJournalDelivery, type MemoryServiceCore, type MemoryServiceOptions,
} from '../memory/service.js';

export type { AtomicNeutralOutboxCapability } from '../memory/access-port.js';
export { MemoryJournalConflictError, MemoryJournalDisabledError } from '../memory/service.js';
export type {
  MemoryJournalDelivery, MemoryServiceOptions, MemoryServiceToolCall, ResolvedMemorySession,
} from '../memory/service.js';
export {
  openPostgresSessionDb, openSqliteSessionDb, SESSION_FRONT_OUTBOX_CHAIN, type MemoryServiceSessionDb,
} from '../session-db/open.js';

/** Canonical route table of the /memory namespace (row 21). The enabled and the
 * degraded compositions mount exactly these paths, so a projection checks its
 * route-coverage registry against this table instead of against itself. */
export const MEMORY_PATHS = ['/v1/health', '/v1/session-front/ingest'] as const;

/** D17 dual signal: the banner a namespace with no bound store always carries. */
export const MEMORY_DEGRADED_BANNER
  = '[DEGRADED MEMORY] the memory backend is not bound in this deployment yet';

/** Fence identity a composition with no store behind it reports. */
export const MEMORY_UNBACKED_FENCE_ID = 'unbacked-memory';

const INVALID_SCHEMA_BODY = {
  error: { code: 'invalid_schema', message: 'ingest body must be a JSON object' },
};

/** A plain object, never a JSON primitive or an array. */
const isPlainObjectBody = (value: unknown): boolean =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The D17 degraded status the unbacked composition serves. */
export const unbackedMemoryStatus = (): ClusterMeshMemoryHealthStatus => ({
  state: 'degraded',
  mode: 'external-host',
  degradedReason: 'remote_unreachable',
  userVisibleBanner: MEMORY_DEGRADED_BANNER,
  pendingOutboxUnits: 0,
  localFenceId: MEMORY_UNBACKED_FENCE_ID,
});

/** The 503 refusal of the unbacked composition: the degraded error owns the
 * code and the retriability, the banner owns the message. */
const unbackedRefusal = () => {
  const refusal = new ClusterMeshMemoryDegradedError(MEMORY_DEGRADED_BANNER);
  return { error: { code: refusal.code, message: refusal.message, retriable: refusal.retriable } };
};

export interface DegradedMemoryNamespaceOptions {
  /** The host's transport fence. Required: an unbacked namespace is never
   * mounted unfenced. */
  readonly authenticate: MiddlewareHandler;
}

/**
 * The explicit degraded, unbacked composition (row 22 projects it in `api`).
 * A host that binds no storage kernel still runs the /memory namespace: this
 * mode takes no writable port and no scope-outbox-v1 capability, so it exposes
 * no successful write path, and it owns the canonical route table and the 503
 * refusal shape. It runs the same authority gate as the enabled router BEFORE
 * that refusal, so binding a kernel in a later row never turns a 503 into a 401
 * for the same request. It serves the D17 degraded truth and nothing else.
 */
export const createDegradedMemoryNamespaceModule = (
  options: DegradedMemoryNamespaceOptions,
): ClusterMeshHonoNamespaceModule => {
  if (typeof options.authenticate !== 'function') {
    throw new Error(
      'createDegradedMemoryNamespaceModule refuses to compose without the host authenticate fence',
    );
  }
  return {
    namespace: '/memory',
    enabled: true,
    createRouter: () => {
      const router = new Hono();
      router.use('/v1/*', options.authenticate);
      router.get('/v1/health', (c) => c.json(unbackedMemoryStatus()));
      router.post('/v1/session-front/ingest', async (c) => {
        let body: unknown;
        try {
          body = await c.req.json();
        } catch {
          return c.json(INVALID_SCHEMA_BODY, 400);
        }
        // The order of the enabled router, minus the store it has not got: the
        // authority gate, then the body shape, then the store outcome — here
        // the degradation refusal. Nothing is written on any of the three.
        const carrier = readH2AMandateCarrier({ header: c.req.header(H2A_MANDATE_HEADER) });
        if (!carrier.ok) {
          return c.json({
            error: { code: carrier.code, message: carrier.reason, retriable: false },
          }, 401);
        }
        if (!isPlainObjectBody(body)) return c.json(INVALID_SCHEMA_BODY, 400);
        return c.json(unbackedRefusal(), 503);
      });
      return router;
    },
  };
};

export interface MemoryNamespaceOptions {
  readonly enabled: boolean;
  readonly port: MemoryAccessPort;
  readonly outbox: AtomicNeutralOutboxCapability;
  /** The enrolled session journal. Absent: the ingest route takes the citation
   * body only, and a session-event envelope is an invalid body. */
  readonly journal?: MemoryJournalDelivery;
}

/** The scope-outbox-v1 claims a durable kernel of this package advertises for
 * the module that holds the access-port store. */
const outboxClaims = () => [
  ...sqliteProfileClaims('engram-memory', true), ...sqliteProfileClaims('session-db', true), ...pgProfileClaims('session-db', true),
].filter((entry) => entry.profile === 'scope-outbox-v1');

/** Fail-closed check that the presented capability is the storage kernel's own
 * scope-outbox-v1 claim with its bound profile ports. */
const requireAtomicOutboxCapability = (outbox: AtomicNeutralOutboxCapability): void => {
  const isKernelCapability = outbox !== null && typeof outbox === 'object'
    && outbox.profile === 'scope-outbox-v1'
    && outboxClaims().some((claim) => outbox.version === claim.version && outbox.digest === claim.digest)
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
          return c.json(INVALID_SCHEMA_BODY, 400);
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
          if (options.journal !== undefined && isSessionEventEnvelope(input)) {
            return c.json({ ok: true, ...await options.journal.deliver(input, { carrier: carrier.carrier }) }, 200);
          }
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
          if (error instanceof SessionCallerMismatchError || error instanceof MemoryJournalDisabledError
            || error instanceof MemoryWorkspaceNotEnrolledError) {
            return c.json({ error: { code: error.code, message: error.message, retriable: false } }, 403);
          }
          if (error instanceof ClusterMeshMemoryDegradedError) {
            return c.json({ error: { code: error.code, message: error.message, retriable: true } }, 503);
          }
          if (error instanceof MemoryCommitGuardError || error instanceof MemoryJournalConflictError) {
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

export interface MemoryService extends MemoryServiceCore {
  /** The enabled /memory namespace over this service, on the canonical route table. */
  readonly module: ClusterMeshHonoNamespaceModule;
}

/**
 * The complete memory service of one workspace (MEM-C1): the durable
 * session-db, the access port, the published session front, the workspace
 * opt-in, the caller directory and, when the host supplies its governed
 * definition, the memory tools on the same storage substrate.
 */
export const createMemoryService = async (options: MemoryServiceOptions): Promise<MemoryService> => {
  const core = await composeMemoryService(options);
  return Object.freeze({
    ...core,
    module: createMemoryNamespaceModule({ enabled: true, port: core.port, outbox: options.sessionDb.outbox, journal: core.journal }),
  });
};

// engram-memory Postgres registration and storage (binding section 2.3).
// Mirrors the Comments architectural pattern: fixed module identity,
// descriptor, effects validator, queries, limits and trusted operations,
// then delegation to `createPostgresKernel`. No connection acquisition or
// migration execution in registration. A host cannot override mandatory
// validation, recovery or ownership through the storage factory.

import type { InjectedPgDriver, PgSession, PostgresStorageOptions, SqlValue } from '../storage/postgres/protocol.js';
import {
  createMemoryWorkflowReservationPort,
  type MemoryWorkflowProjector,
  type MemoryWorkflowStoreHandle,
  type MemoryWorkflowStoreSession,
} from './sqlite.js';
import { createPostgresKernel } from '../storage/postgres/index.js';
import { loadPgAssets } from '../storage/postgres/migrations.js';
import { decodePgText } from '../storage/postgres/codec.js';
import { StorageDeniedError, StorageInvalidCommandError, StorageUnavailableError } from '../storage/errors.js';
import { MemoryHostDriverRequiredError } from './sqlite.js';
import type { AtomicUnit } from '../storage/atomic.js';
import { MEMORY_DESCRIPTOR } from './manifest.js';
import { MEMORY_PG_QUERIES } from './postgres-queries.js';
import { MEMORY_STORAGE_LIMITS } from './limits.js';
import { parseMemoryMetamodelRecordKey, projectMemoryPgEffects, validateMemoryPgEffects } from './projection.js';
import type { PgRegisteredProjection } from '../storage/postgres/protocol.js';
import {
  isMemoryAdmissionOutcome,
  isMemoryCaptureProof,
  validateAdmissionTransition,
  validateCaptureTransition,
} from './validation.js';

export interface MemoryPostgresRegistration {
  readonly assets: Awaited<ReturnType<typeof loadPgAssets>>;
  readonly descriptor: typeof MEMORY_DESCRIPTOR;
  readonly validateEffects: PgRegisteredProjection;
  readonly projection: PgRegisteredProjection;
  readonly queries: typeof MEMORY_PG_QUERIES;
  readonly limits: typeof MEMORY_STORAGE_LIMITS;
}

const decodeUpdateValue = (value: unknown): unknown => {
  const candidate = value as { readonly format?: unknown; readonly data?: unknown };
  const text =
    candidate.format === 'base64' && typeof candidate.data === 'string'
      ? Buffer.from(candidate.data, 'base64').toString('utf8')
      : candidate.data;
  if (typeof text !== 'string') throw new StorageInvalidCommandError('memory aggregate update requires an encoded value');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new StorageInvalidCommandError('memory aggregate update requires JSON bytes');
  }
};

const updateKind = (key: string): string | null => {
  try {
    const parsed: unknown = JSON.parse(key);
    return Array.isArray(parsed) && typeof parsed[0] === 'string' ? (parsed[0] as string) : null;
  } catch {
    return null;
  }
};

/**
 * Current-state reader for stateful enforcement: returns the decoded
 * aggregate value already stored under the key, or undefined when absent.
 * The G1b transactional projection will supply a backend-backed reader;
 * tests and offline composition supply their own.
 */
export type MemoryCurrentStateResolver = (key: string) => Promise<unknown>;

/** Stored aggregate envelope as returned by kernel aggregate reads. */
export interface MemoryStoredAggregate {
  readonly value: { readonly format: 'utf8' | 'base64'; readonly data: string };
}

/**
 * Build a current-state resolver from a kernel-style aggregate reader.
 * Stored bytes decode through the same envelope path as proposed updates,
 * so transition validators compare identical representations. G1b will
 * supply the backend-backed reader from its transactional projection.
 */
export const resolveMemoryCurrentFromAggregates = (
  readAggregate: (key: string) => Promise<MemoryStoredAggregate | null>,
): MemoryCurrentStateResolver => async (key: string): Promise<unknown> => {
  const found = await readAggregate(key);
  if (found === null || found === undefined) return undefined;
  return decodeUpdateValue(found.value);
};

/**
 * Mandatory structural validation before projection: capture and admission
 * aggregates must carry well-formed proofs, and capture completion units
 * carry strictly zero appends. When a current-state resolver is supplied,
 * K7 capture and K8 admission transitions are enforced statefully: a
 * higher-version write that changes the original proof or outcome is
 * refused before effects, and identical replay passes through.
 */
export const validateMemoryEffects = async (
  effects: AtomicUnit,
  resolveCurrent?: MemoryCurrentStateResolver,
): Promise<void> => {
  let completesCapture = false;
  for (const update of effects.updates) {
    const kind = updateKind(update.key);
    if (kind === null) throw new StorageInvalidCommandError('memory aggregate update requires a compound key');
    const value = decodeUpdateValue(update.value);
    if (kind === 'memory-capture-idempotency-v1') {
      if (!isMemoryCaptureProof(value)) {
        throw new StorageInvalidCommandError('memory capture update requires a capture proof value');
      }
      completesCapture ||= value.revision !== 1;
      if (resolveCurrent !== undefined) {
        const current = await resolveCurrent(update.key);
        const transition = validateCaptureTransition(current ?? null, value);
        if (!transition.ok) {
          throw new StorageInvalidCommandError(
            `memory capture first proof is immutable: ${transition.errors.join('; ')}`,
          );
        }
      }
    } else if (kind === 'memory-admission-outcome-v1') {
      if (!isMemoryAdmissionOutcome(value)) {
        throw new StorageInvalidCommandError('memory admission update requires an admission outcome value');
      }
      if (resolveCurrent !== undefined) {
        const current = await resolveCurrent(update.key);
        const transition = validateAdmissionTransition(current ?? null, value);
        if (!transition.ok) {
          throw new StorageInvalidCommandError(
            `memory admission first proof is immutable: ${transition.errors.join('; ')}`,
          );
        }
      }
    }
  }
  if (completesCapture && effects.appends.length !== 0) {
    throw new StorageInvalidCommandError('memory capture completion carries strictly zero appends');
  }
};

/**
 * Track-lineage overwrite witness (§5.3), one rule set for both backends,
 * applied per record of a unit whose metamodel key carries the `track`
 * lineage:
 * 1. no incumbent — creation, no witness required (§5.3 covers overwrites
 *    only; creation authority is row 20 / 6A-S1c);
 * 2. incumbent with identical `bytes.format`, identical `bytes.data` and
 *    identical `contentHash` — identical replay, passes, storage treats it
 *    as a no-op;
 * 3. anything else — the structural witness is required: a
 *    `trackControlled` value embedding the `sentropic.track` mandate that
 *    carries the `track:control` right and names the incumbent content
 *    hash as its expected revision (`expectedRevisionDigestSha256`);
 *    missing, malformed or stale predecessor → StorageDeniedError →
 *    neutral `unauthorized`;
 * 4. witness valid and predecessor current — the guard passes and the
 *    storage layer decides (OD1-A: the differing bytes are refused with the
 *    frozen immutability error and the incumbent stays byte-for-byte).
 * Staging the `proposed` conflict candidate from that refusal is engram row 3 (plan/10 row 3, SPEC_ENGRAM_METAMODEL_AND_LINEAGE_REGISTRY.md:867).
 * Structural check only: mandate signature verification is row 20 (6A-S1b)
 * and is not pre-empted here.
 */
export const assertMemoryTrackOverwrite = async (
  records: ReadonlyArray<{
    readonly key: string;
    readonly bytes: { readonly format: string; readonly data: string };
    readonly contentHash: string;
  }>,
  resolveIncumbent: (key: string) => Promise<{
    readonly bytes: { readonly format: string; readonly data: string };
    readonly contentHash: string;
  } | null>,
): Promise<void> => {
  for (const record of records) {
    if (parseMemoryMetamodelRecordKey(record.key)?.lineage !== 'track') continue;
    const incumbent = await resolveIncumbent(record.key);
    if (incumbent === null) continue;
    if (incumbent.contentHash === record.contentHash
      && incumbent.bytes.format === record.bytes.format
      && incumbent.bytes.data === record.bytes.data) continue;
    let value: unknown = null;
    try { value = JSON.parse(record.bytes.data); } catch { value = null; }
    const candidate = (value ?? {}) as Record<string, unknown>;
    const control = candidate['trackControl'] as Record<string, unknown> | undefined;
    const mandate = control?.['mandate'] as Record<string, unknown> | undefined;
    const rights = (mandate?.['body'] as Record<string, unknown> | undefined)?.['rights'];
    const signatures = mandate?.['signatures'];
    if (
      candidate['trackControlled'] !== true ||
      typeof control !== 'object' || control === null ||
      typeof mandate !== 'object' || mandate === null ||
      mandate['protocol'] !== 'sentropic.h2a' ||
      mandate['artifactKind'] !== 'MANDATE' ||
      !Array.isArray(rights) || !rights.includes('track:control') ||
      !Array.isArray(signatures) || signatures.length === 0 ||
      control['expectedRevisionDigestSha256'] !== incumbent.contentHash
    ) {
      throw new StorageDeniedError('track-lineage overwrite requires its authority witness');
    }
  }
};

export const createMemoryPostgresRegistration = async (): Promise<MemoryPostgresRegistration> =>
  Object.freeze({
    assets: await loadPgAssets({ memory: true }),
    descriptor: MEMORY_DESCRIPTOR,
    validateEffects: validateMemoryPgEffects,
    projection: projectMemoryPgEffects,
    queries: MEMORY_PG_QUERIES,
    limits: MEMORY_STORAGE_LIMITS,
  });

/** Host-owned PG driver identity: named versioned artifact, hex digest. */
export interface MemoryPostgresDriverIdentity {
  readonly name: string;
  readonly version: string;
  readonly artifactDigest: string;
}

/**
 * Qualified host-owned PG driver/pool provider. The host composition owns
 * the pool lifecycle and passes the provider explicitly — including the
 * live pool, so installed calls run through the exact pool the provider
 * describes. Engram receives the neutral binding only, never the pool,
 * raw SQL access or this provider.
 */
export interface MemoryPostgresDriverProvider {
  readonly identity: MemoryPostgresDriverIdentity;
  readonly serverFloor: string;
  readonly pool: InjectedPgDriver;
}

/** Pinned server floor (the qualification stack runs postgres:17); kept literal. */
export const MEMORY_PG_SERVER_FLOOR = '17.0.0' as const;

const HEX64 = /^[a-f0-9]{64}$/;

const parseServer = (version: string): [number, number, number] => {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version);
  if (!match) throw new StorageUnavailableError(`unreadable memory PG server version: ${version}`);
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
};

const serverAtLeast = (version: string, floor: string): boolean => {
  const [a, b, c] = parseServer(version);
  const [x, y, z] = parseServer(floor);
  return a !== x ? a > x : b !== y ? b > y : c >= z;
};

/** Object-level provider check: explicit host provider with a qualified identity, floor and live pool. */
export const checkMemoryPostgresDriver = (driver: unknown): MemoryPostgresDriverProvider => {
  if (typeof driver !== 'object' || driver === null) {
    throw new MemoryHostDriverRequiredError(
      'memory Postgres storage requires an explicit host-injected driver provider',
    );
  }
  const pool = (driver as { readonly pool?: unknown }).pool;
  if (
    typeof pool !== 'object' ||
    pool === null ||
    typeof (pool as { readonly transaction?: unknown }).transaction !== 'function'
  ) {
    throw new MemoryHostDriverRequiredError('memory driver provider requires the live host pool');
  }
  const candidate = (driver as { readonly identity?: unknown }).identity;
  const floor = (driver as { readonly serverFloor?: unknown }).serverFloor;
  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    typeof (candidate as Record<string, unknown>)['name'] !== 'string' ||
    ((candidate as Record<string, unknown>)['name'] as string).length === 0 ||
    typeof (candidate as Record<string, unknown>)['version'] !== 'string' ||
    ((candidate as Record<string, unknown>)['version'] as string).length === 0 ||
    typeof (candidate as Record<string, unknown>)['artifactDigest'] !== 'string' ||
    !HEX64.test((candidate as Record<string, unknown>)['artifactDigest'] as string)
  ) {
    throw new MemoryHostDriverRequiredError('memory driver provider requires a named versioned artifact identity');
  }
  if (typeof floor !== 'string' || !serverAtLeast(floor, MEMORY_PG_SERVER_FLOOR)) {
    throw new StorageUnavailableError('memory PG server is below the qualified floor');
  }
  return driver as MemoryPostgresDriverProvider;
};

/**
 * Live provider verification: run `SHOW server_version` through the
 * provider's own pool and require it to meet the declared floor. This
 * proves the pool is the installed one, not a metadata-only record.
 */
export const verifyMemoryPostgresProvider = async (
  driver: unknown,
): Promise<MemoryPostgresDriverProvider> => {
  const provider = checkMemoryPostgresDriver(driver);
  const version = await provider.pool.transaction(
    { isolation: 'serializable', readOnly: true, deadlineMs: 5000 },
    (session) =>
      session.execute({ text: 'SHOW server_version', values: [] }).then((result) => {
        const row = result.rows[0] as Record<string, unknown> | undefined;
        return decodePgText(row?.['server_version']);
      }),
  );
  if (!serverAtLeast(version, provider.serverFloor)) {
    throw new StorageUnavailableError('memory PG server is below the provider floor');
  }
  return provider;
};

/**
 * Postgres storage composition, opened from the checked host provider
 * (r2 P1-B). The factory checks the provider (identity, floor, live pool),
 * fills the E6 stateful pieces (module assets, descriptor, effects
 * validation, projection, queries, limits) from the memory registration and
 * opens the kernel on the provider's own pool: installed calls run through
 * the exact pool the provider describes, never a separately wired driver.
 * The host applies migrations (E2 owns the migration writer); without the
 * provider no backend is reachable and the factory refuses with
 * `unavailable`. Engram never calls this factory: it receives the neutral
 * grant only.
 * Runtime pin (r2 P1-B'/r5): the caller owns exactly layout, history and
 * cursorSecret. Factory-owned keys are dropped (the E6 registration always
 * wins); any other key — notably an injected `operations` object, which the
 * kernel would install as custom operations bypassing validateEffects — is
 * refused with a denial, never ignored and never forwarded.
 */
export const createMemoryPostgresStorage = async (
  options: Omit<
    PostgresStorageOptions,
    | 'moduleId'
    | 'driver'
    | 'assets'
    | 'descriptor'
    | 'projection'
    | 'validateEffects'
    | 'queries'
    | 'operations'
    | 'limits'
  > & {
    readonly provider: MemoryPostgresDriverProvider;
  },
): Promise<Awaited<ReturnType<typeof createPostgresKernel>>> => {
  const { provider, layout, history, cursorSecret, ...rest } = (options ?? {}) as Partial<PostgresStorageOptions> & {
    readonly provider?: unknown;
  };
  // Allowlist (r2 P1-B'' / r5): the caller owns exactly layout, history
  // and cursorSecret. Factory-owned keys (moduleId, driver, assets,
  // descriptor, projection, validateEffects, queries, limits) are dropped —
  // the E6 registration below always wins. Anything else — notably an
  // injected `operations` object, which the kernel would install as custom
  // operations bypassing validateEffects — is refused, never ignored.
  const dropped = new Set([
    'moduleId', 'driver', 'assets', 'descriptor',
    'projection', 'validateEffects', 'queries', 'limits',
  ]);
  const smuggled = Object.keys(rest).filter((key) => !dropped.has(key));
  if (smuggled.length > 0) {
    throw new StorageDeniedError(
      `memory Postgres composition refuses caller-owned kernel keys: ${smuggled.sort().join(', ')}`,
    );
  }
  if (typeof provider !== 'object' || provider === null) {
    throw new StorageUnavailableError(
      'memory Postgres composition requires the checked host provider for the G1b stateful projection: no backend reachable',
    );
  }
  if (typeof layout !== 'object' || layout === null || typeof history !== 'object' || history === null) {
    throw new StorageUnavailableError('memory Postgres composition requires the host layout and history');
  }
  if (typeof cursorSecret !== 'string' || cursorSecret.length === 0) {
    throw new StorageUnavailableError('memory Postgres composition requires the host cursor secret');
  }
  const checked = checkMemoryPostgresDriver(provider);
  const registration = await createMemoryPostgresRegistration();
  return createPostgresKernel({
    ...registration,
    moduleId: 'engram-memory',
    driver: checked.pool,
    layout,
    history,
    cursorSecret,
  });
};

/** Postgres binding of the durable workflow machine (shared port core in `sqlite.ts`). */
export const createMemoryPostgresWorkflowStoreV1 = async (input: {
  readonly driver: unknown;
  readonly schemaName: string;
  readonly project: MemoryWorkflowProjector;
}): Promise<MemoryWorkflowStoreHandle> => {
  // The live host pool itself, not the named provider: the store runs inside
  // an already-qualified host composition, and the first CREATE TABLE proves
  // the pool live. No fallback pool is ever selected.
  const pool = input?.driver as { readonly transaction?: unknown } | null | undefined;
  if (typeof pool !== 'object' || pool === null || typeof pool.transaction !== 'function') {
    throw new MemoryHostDriverRequiredError('memory Postgres workflow store requires the live host pool');
  }
  const schemaName = input?.schemaName;
  if (typeof schemaName !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(schemaName)) {
    throw new StorageInvalidCommandError('memory Postgres workflow store requires a valid schema name');
  }
  if (typeof input?.project !== 'function') {
    throw new StorageInvalidCommandError('memory workflow store requires a projector');
  }
  const reservationsTable = `"${schemaName}".memory_workflow_reservations`;
  const confirmationsTable = `"${schemaName}".memory_workflow_confirmations`;
  const sessionFor = (session: PgSession): MemoryWorkflowStoreSession => ({
    execute: async (statement) => {
      const result = await session.execute({ text: statement.text, values: statement.values as SqlValue[] });
      // DDL statements return no row set; only SELECT carries rows.
      return { rows: (result.rows ?? []).map((row) => ({ ...row })) };
    },
  });
  const transact = <T>(operation: (session: MemoryWorkflowStoreSession) => Promise<T>): Promise<T> =>
    (pool as InjectedPgDriver).transaction({ isolation: 'serializable', readOnly: false, deadlineMs: 5000 }, (session) =>
      operation(sessionFor(session)));
  await transact(async (session): Promise<void> => {
    await session.execute({
      text: `CREATE TABLE IF NOT EXISTS ${reservationsTable}(ref text PRIMARY KEY, lookup_key text UNIQUE NOT NULL, entry text NOT NULL);` +
        `CREATE TABLE IF NOT EXISTS ${confirmationsTable}(confirmation_ref text PRIMARY KEY, reservation_ref text NOT NULL, session_binding text NOT NULL)`,
      values: [],
    });
  });
  const store = createMemoryWorkflowReservationPort({
    transact, project: input.project, reservationsTable, confirmationsTable,
  });
  // The pool stays host-owned: closing the store releases nothing.
  return { store, close: async (): Promise<void> => undefined };
};

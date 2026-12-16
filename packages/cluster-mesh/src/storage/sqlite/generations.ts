// Row 16 (S2g) — Durable SQLite GenerationBackendPort implementation
// (SPEC_L3A v4.2 §§8.3, 12.2 Rules 1-9, 14.1, 15, 16.1).
// Persists views, receipts, journal, generations, indexed delta manifests,
// canonical records (committed & private), E1/E1L/E2/E3 evidence, producer
// bindings, and v1/v2 leased pins in real SQLite tables coordinated by one
// single-writer scheduler and verified inside BEGIN IMMEDIATE transactions.

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type {
  GenerationBackendPort,
  GenerationLifecycleEvidence,
  GenerationLineageEvidence,
  LeasedSnapshotBackendPort,
  LeasedSnapshotsV2Policy,
} from '../backend.js';
import {
  DEFAULT_REBASE_BACKEND_MAXIMA,
  MAX_REBASE_LINEAGE_STEPS,
  type DecimalCounter,
  type GenerationBeginOptions,
  type GenerationDependencyTarget,
  type GenerationLineageTip,
  type GenerationRebaseOptions,
  type GenerationRebaseResult,
  type GenerationRetention,
  type GenerationRetirement,
  type GenerationStageInput,
  type QualifiedAuthorityCommitContext,
  type QualifiedAuthorityReadContext,
  type RebaseBackendMaxima,
  type RebasedGenerationHandle,
  type RetiredGenerationRebaseResult,
  type RetiredRebaseReason,
  type StorageScope,
  type WriterFence,
} from '../contracts.js';
import type { GenerationDescriptorConfig } from '../descriptor.js';
import {
  StorageCapacityExceededError,
  StorageCasConflictError,
  StorageDeniedError,
  StorageIdempotencyConflictError,
  StorageInvalidCommandError,
  StorageNotFoundError,
  StorageUnavailableError,
} from '../errors.js';
import type { GenerationBase, GenerationHandle, GenerationReceipt, GenerationState } from '../generations.js';
import { CanonicalOwnershipError } from '../instance-ownership.js';
import { GENERATION_FAMILY_CATALOGUE, type GenerationFamilyClaim } from '../profiles.js';
import type { SqliteEngine } from './engine.js';
import { DEFAULT_SQLITE_LEASE_POLICY_V2, SqlitePinStore, type SqlitePinHost } from './pins.js';
import { SqliteWriterScheduler, type SqliteWriterLane } from './scheduler.js';

export interface SqliteGenerationBackendOptions {
  readonly claims?: readonly GenerationFamilyClaim[];
  readonly rebaseMaxima?: Readonly<RebaseBackendMaxima>;
  readonly leasePolicyV2?: Readonly<LeasedSnapshotsV2Policy> | undefined;
  readonly includeLeases?: boolean;
  readonly backendClock?: () => string;
  readonly tokenSecret?: string;
  readonly scheduler?: SqliteWriterScheduler;
}

interface StoredRelationship {
  readonly kind: 'add' | 'remove';
  readonly relation: string;
  readonly from: string;
  readonly to: string;
}

interface GenDbRow {
  generation: string;
  view_name: string;
  view_ref: string;
  state: GenerationState;
  base_generation: string | null;
  base_pointer_version: number;
  pointer_version: number | null;
  records_json: string;
  canonical_refs_json: string;
  projections_json: string;
  memberships_json: string;
  relationships_json: string;
  stamps_json: string;
  frozen_json: string | null;
  frozen_values_json: string;
  sealed: number;
  min_stamp_json: string;
  content_json: string | null;
  content_projections_json: string | null;
  content_memberships_json: string | null;
  content_relationships_json: string | null;
  corrupted: number;
}

interface DeltaDbRow {
  generation: string;
  view_name: string;
  pointer_version: number;
  base_generation: string | null;
  base_pointer_version: number;
  records_json: string;
  memberships_json: string;
  projections_json: string;
  relationships_json: string;
}

interface E1DbRow {
  generation: string;
  view_ref: string;
  lineage: string;
  base_generation: string | null;
  base_pointer_version: number;
  state: GenerationState;
  retention: GenerationRetention;
  retirement_json: string | null;
}

interface E1lDbRow {
  lineage: string;
  view_ref: string;
  tip: string;
  steps: number;
  binding: 'unbound' | 'active' | 'consumed' | 'released';
  purged: null | 'committed' | 'private';
}

const GENERATIONS_SQL_URL = new URL('../../../assets/storage/sqlite/001-generations.sql', import.meta.url);
let cachedGenerationsSql: string | undefined;
const loadGenerationsSql = (): string => {
  if (cachedGenerationsSql === undefined) {
    cachedGenerationsSql = readFileSync(GENERATIONS_SQL_URL, 'utf8');
  }
  return cachedGenerationsSql;
};

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const cmpUtf8 = (a: string, b: string): number => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const isBusyError = (error: unknown): boolean => /busy|locked/i.test((error as Error)?.message ?? '');

const canonicalJcs = (value: unknown): string => {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJcs(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort(cmp);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJcs(obj[k])}`).join(',')}}`;
};

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const hmacSha256 = (key: Buffer, text: string): string => createHmac('sha256', key).update(text, 'utf8').digest('hex');

const sealPrivateValue = (key: Buffer, plaintext: string): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${tag.toString('hex')}:${ct.toString('hex')}`;
};

const unsealPrivateValue = (key: Buffer, encoded: string): string => {
  const parts = encoded.split(':');
  if (parts.length !== 5 || parts[0] !== 'enc' || parts[1] !== 'v1') {
    throw new StorageUnavailableError('corrupt private sealed payload');
  }
  const iv = Buffer.from(parts[2]!, 'hex');
  const tag = Buffer.from(parts[3]!, 'hex');
  const ct = Buffer.from(parts[4]!, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
};

const issue = (prefix: string): string => `${prefix}-${randomBytes(12).toString('hex')}`;
const own = <T>(map: Record<string, T>, key: string): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);

const checkName = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || value.length === 0 || value === '__proto__') {
    throw new StorageInvalidCommandError(`invalid ${what}`);
  }
  return value;
};

const handleOf = (view: string, generation: string, base: GenerationBase): GenerationHandle =>
  Object.freeze({ view, generation, base: Object.freeze({ generation: base.generation, pointerVersion: base.pointerVersion }) });

const relIdentity = (rel: { readonly relation: string; readonly from: string; readonly to: string }): string =>
  canonicalJcs([rel.relation, rel.from, rel.to]);

const descriptorOf = (ctx: QualifiedAuthorityCommitContext): GenerationDescriptorConfig | null =>
  (ctx as QualifiedAuthorityCommitContext & { readonly descriptor?: GenerationDescriptorConfig | null }).descriptor ?? null;

const matchRecordRule = (descriptor: GenerationDescriptorConfig | null, key: string) =>
  descriptor?.recordRules.find((r) => key.startsWith(r.prefix));

const matchMembershipRule = (descriptor: GenerationDescriptorConfig | null, key: string) =>
  descriptor?.membershipRules?.find((r) => key.startsWith(r.prefix));

const matchProjectionRule = (descriptor: GenerationDescriptorConfig | null, key: string) =>
  descriptor?.projectionRules?.find((r) => key.startsWith(r.prefix));

const matchRelationshipRule = (descriptor: GenerationDescriptorConfig | null, relation: string) =>
  descriptor?.relationshipRules?.find((r) => r.relationshipType === relation);

const domainForRecord = (descriptor: GenerationDescriptorConfig | null, key: string): string | undefined =>
  matchRecordRule(descriptor, key)?.observationDomain;

const domainForMembership = (descriptor: GenerationDescriptorConfig | null, key: string): string | undefined => {
  if (!descriptor) return undefined;
  if (descriptor.membershipRules) return matchMembershipRule(descriptor, key)?.observationDomain;
  return matchRecordRule(descriptor, key)?.observationDomain;
};

const domainForProjection = (descriptor: GenerationDescriptorConfig | null, key: string): string | undefined =>
  matchProjectionRule(descriptor, key)?.observationDomain;

const domainForRelationship = (descriptor: GenerationDescriptorConfig | null, relation: string): string | undefined =>
  matchRelationshipRule(descriptor, relation)?.observationDomain;

export class SqliteGenerationBackend implements GenerationBackendPort {
  readonly claims: readonly GenerationFamilyClaim[];
  readonly rebaseMaxima: Readonly<RebaseBackendMaxima>;
  readonly leasePolicyV2?: Readonly<LeasedSnapshotsV2Policy>;
  readonly leases?: LeasedSnapshotBackendPort;
  readonly scheduler: SqliteWriterScheduler;

  private readonly pinStore: SqlitePinStore;
  private readonly backendClockFn?: () => string;
  private readonly tokenSecretOverride?: string;
  private readonly descriptorConfigs = new Map<string, GenerationDescriptorConfig | null>();
  private barrierChecker?: (scope: StorageScope, view: string) => boolean;
  private fenceChecker?: (scope: StorageScope, fence: WriterFence | null, op: 'write' | 'publish' | 'maintain') => void;
  private pendingFailures = 0;
  private privilegedDisposalDepth = 0;

  constructor(
    readonly engine: SqliteEngine,
    options: SqliteGenerationBackendOptions = {},
  ) {
    this.claims = Object.freeze([...(options.claims ?? GENERATION_FAMILY_CATALOGUE)]);
    this.rebaseMaxima = Object.freeze({ ...(options.rebaseMaxima ?? DEFAULT_REBASE_BACKEND_MAXIMA) });
    this.leasePolicyV2 = 'leasePolicyV2' in options ? options.leasePolicyV2 : DEFAULT_SQLITE_LEASE_POLICY_V2;
    this.backendClockFn = options.backendClock;
    this.tokenSecretOverride = options.tokenSecret;
    this.scheduler = options.scheduler ?? new SqliteWriterScheduler();

    this.engine.db.exec(loadGenerationsSql());
    this.#ensureColumn('cm_gen_views', 'metadata_sealed', 'INTEGER NOT NULL DEFAULT 0');
    this.#ensureColumn('cm_gen_e2', 'sealed_producer', 'TEXT');
    this.#ensureColumn('cm_gen_e3', 'sealed_report', 'TEXT');
    this.#ensureColumn('cm_gen_producers', 'sealed_producer', 'TEXT');

    const pinHost: SqlitePinHost = {
      engine: this.engine,
      leasePolicyV2: this.leasePolicyV2,
      backendClock: this.backendClockFn,
      tokenSecretOverride: this.tokenSecretOverride,
      scopeKey: (m, inc, scope) => this.#scopeKey(m, inc, scope),
      runRead: (ctx, views, body) => this.#read(ctx, views, body),
      runReadWrite: (ctx, views, body) => this.#readWrite(ctx, views, body),
      checkBarriers: (scope, views) => this.#checkBarriers(scope, views),
      ensureViewRegistry: (sk, view, desc) => this.#ensureViewRegistry(sk, view, desc),
      lookupViewRegistry: (sk, view) => this.#lookupViewRegistry(sk, view),
      viewNameForRef: (sk, vRef) => this.#viewNameForRef(sk, vRef),
      readViewRow: (sk, view) => {
        const v = this.#readView(sk, view);
        return { generation: v.generation, version: v.version };
      },
      ensureIncarnationTokenSecret: (m, inc) => this.#ensureIncarnationTokenSecret(m, inc),
      resolveDescriptor: (m, inc, exp) => this.#resolveDescriptor(m, inc, exp),
    };
    this.pinStore = new SqlitePinStore(pinHost);
    if (options.includeLeases !== false) {
      this.leases = Object.freeze<LeasedSnapshotBackendPort>({
        acquirePinV1: (ctx, views, ttlMs) => this.pinStore.acquirePinV1(ctx, views, ttlMs),
        readPinnedV1: (ctx, pin, view, key) => this.pinStore.readPinnedV1(ctx, pin, view, key),
        releasePinV1: (ctx, pin) => this.pinStore.releasePinV1(ctx, pin),
        acquirePinV2: (ctx, views, ttlMs, opts) => this.pinStore.acquirePinV2(ctx, views, ttlMs, opts),
        readPinnedV2: (ctx, pin, view, key) => this.pinStore.readPinnedV2(ctx, pin, view, key),
        releasePinV2: (ctx, pin) => this.pinStore.releasePinV2(ctx, pin),
      });
    }
  }

  // ---- Hooks & Test/S3 integration seams ----

  setBarrierChecker(fn: ((scope: StorageScope, view: string) => boolean) | undefined): void {
    this.barrierChecker = fn;
  }

  setFenceChecker(fn: ((scope: StorageScope, fence: WriterFence | null, op: 'write' | 'publish' | 'maintain') => void) | undefined): void {
    this.fenceChecker = fn;
  }

  failNextCommit(): void {
    this.pendingFailures += 1;
  }

  /** Test seam (E0-5 / B11): marks a generation payload corrupted/missing while E1 stays retained. */
  corruptGeneration(generation: string): void {
    this.engine.assertOwnership();
    this.engine.db
      .prepare('UPDATE cm_gen_generations SET corrupted = 1, content_json = NULL, content_projections_json = NULL WHERE generation = ?')
      .run(generation);
  }

  /** Test seam (B8 a2): raises stored observation frontier without changing pointer. */
  raiseObservationFrontier(view: string, domain: string, value: DecimalCounter): void {
    this.engine.assertOwnership();
    const rows = this.engine.db
      .prepare('SELECT scope_key AS scopeKey, frontier_json AS frontierJson FROM cm_gen_views WHERE view_name = ?')
      .all(view) as unknown as readonly { scopeKey: string; frontierJson: string }[];
    const update = this.engine.db.prepare('UPDATE cm_gen_views SET frontier_json = ? WHERE scope_key = ? AND view_name = ?');
    for (const row of rows) {
      const frontier = JSON.parse(row.frontierJson) as Record<string, DecimalCounter>;
      frontier[domain] = value;
      update.run(JSON.stringify(frontier), row.scopeKey, view);
    }
  }

  /** Test seam (B9 b): prunes E3 report without touching E1/E1L/E2. */
  pruneReport(predecessorGeneration: string): void {
    this.engine.assertOwnership();
    this.engine.db.prepare('UPDATE cm_gen_e3 SET report_available = 0 WHERE predecessor = ?').run(predecessorGeneration);
  }

  /** Reclaims v2 pin/token metadata past its retention horizon (R6-N11). */
  reclaimExpiredV2Metadata(nowIso?: string): number {
    this.engine.assertOwnership();
    const nowMs = Date.parse(nowIso ?? this.backendClockFn?.() ?? new Date().toISOString());
    return this.pinStore.reclaimExpiredV2Metadata(nowMs);
  }

  // ---- Internal helpers ----

  #scopeKey(moduleId: string, incarnation: string, scope: StorageScope): string {
    return JSON.stringify([moduleId, incarnation, scope.tenantId, scope.workspaceId]);
  }

  #ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.engine.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as readonly { name: string }[];
    if (!cols.some((c) => c.name === column)) {
      this.engine.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  #lookupPrivateKey(scopeKey: string, viewRef: string): Buffer | undefined {
    const row = this.engine.db
      .prepare('SELECT key_hex AS keyHex FROM cm_gen_private_keys WHERE scope_key = ? AND view_ref = ?')
      .get(scopeKey, viewRef) as { keyHex: string } | undefined;
    return row ? Buffer.from(row.keyHex, 'hex') : undefined;
  }

  #ensurePrivateKey(scopeKey: string, viewRef: string): Buffer {
    const existing = this.#lookupPrivateKey(scopeKey, viewRef);
    if (existing) return existing;
    const key = randomBytes(32);
    this.engine.db
      .prepare('INSERT INTO cm_gen_private_keys(scope_key, view_ref, key_hex) VALUES(?, ?, ?)')
      .run(scopeKey, viewRef, key.toString('hex'));
    return key;
  }

  #requirePrivateKey(scopeKey: string, viewRef: string): Buffer {
    const key = this.#lookupPrivateKey(scopeKey, viewRef);
    if (!key) {
      throw new StorageUnavailableError('missing disposable private key');
    }
    return key;
  }

  #incarnationKey(moduleId: string, incarnation: string): string {
    return JSON.stringify([moduleId, incarnation]);
  }

  #resolveDescriptor(
    moduleId: string,
    storeIncarnation: string,
    explicit?: GenerationDescriptorConfig | null,
  ): GenerationDescriptorConfig | null {
    const key = this.#incarnationKey(moduleId, storeIncarnation);
    if (explicit !== undefined) {
      if (!this.descriptorConfigs.has(key) || (explicit !== null && this.descriptorConfigs.get(key) === null)) {
        this.descriptorConfigs.set(key, explicit);
      }
      return explicit;
    }
    return this.descriptorConfigs.get(key) ?? null;
  }

  #ensureIncarnationTokenSecret(moduleId: string, storeIncarnation: string): string {
    const row = this.engine.db
      .prepare('SELECT token_secret AS tokenSecret FROM cm_gen_incarnations WHERE module_id = ? AND store_incarnation = ?')
      .get(moduleId, storeIncarnation) as { tokenSecret: string } | undefined;
    if (row) return row.tokenSecret;
    const secret = this.tokenSecretOverride ?? randomBytes(32).toString('hex');
    this.engine.db
      .prepare(
        `INSERT INTO cm_gen_incarnations(module_id, store_incarnation, descriptor_digest, token_secret)
         VALUES(?, ?, NULL, ?)`,
      )
      .run(moduleId, storeIncarnation, secret);
    return secret;
  }

  #checkDescriptorDigest(moduleId: string, storeIncarnation: string, descriptorDigest: string | null): void {
    const row = this.engine.db
      .prepare('SELECT descriptor_digest AS descriptorDigest FROM cm_gen_incarnations WHERE module_id = ? AND store_incarnation = ?')
      .get(moduleId, storeIncarnation) as { descriptorDigest: string | null } | undefined;
    const expected = descriptorDigest ?? '';
    if (row && row.descriptorDigest !== null) {
      if (row.descriptorDigest !== expected) {
        throw new StorageInvalidCommandError('generation descriptor changed for this store incarnation');
      }
      return;
    }
    const secret = this.tokenSecretOverride ?? randomBytes(32).toString('hex');
    if (row) {
      this.engine.db
        .prepare('UPDATE cm_gen_incarnations SET descriptor_digest = ? WHERE module_id = ? AND store_incarnation = ?')
        .run(expected, moduleId, storeIncarnation);
    } else {
      this.engine.db
        .prepare(
          `INSERT INTO cm_gen_incarnations(module_id, store_incarnation, descriptor_digest, token_secret)
           VALUES(?, ?, ?, ?)`,
        )
        .run(moduleId, storeIncarnation, expected, secret);
    }
  }

  /** Privileged physical disposal hook for S3 SqlitePurgeStore: suspends barrier
   * checks ONLY during authorized disposal inside the coordinated single writer. */
  async runPrivilegedDisposal<T>(work: () => Promise<T>): Promise<T> {
    return this.scheduler.schedule('hot', async () => {
      this.privilegedDisposalDepth += 1;
      try {
        return await work();
      } finally {
        this.privilegedDisposalDepth -= 1;
      }
    });
  }

  #checkBarriers(scope: StorageScope, views: readonly string[]): void {
    if (!this.barrierChecker || this.privilegedDisposalDepth > 0) return;
    for (const v of views) {
      if (this.barrierChecker(scope, v)) {
        throw new StorageDeniedError('Denied');
      }
    }
  }

  #txBarrierSnapshot(scope: StorageScope): ((view: string) => boolean) | undefined {
    const checker = this.barrierChecker;
    if (!checker || this.privilegedDisposalDepth > 0) return undefined;
    return (view: string) => checker(scope, view);
  }

  #beginImmediate(): void {
    try {
      this.engine.db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (!isBusyError(error)) throw error;
      throw new CanonicalOwnershipError('instance-busy', `SQLite generation tx could not start: ${(error as Error).message}`);
    }
  }

  #commit<T>(
    ctx: QualifiedAuthorityCommitContext,
    targetViews: readonly string[],
    lane: SqliteWriterLane,
    body: (scopeKey: string) => T,
  ): Promise<T> {
    const scopeKey = this.#scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    return this.scheduler.schedule(lane, async () => {
      this.engine.assertOwnership();
      await ctx.assertCommitAuthority(this.#txBarrierSnapshot(ctx.scope));
      this.#beginImmediate();
      try {
        this.engine.assertOwnership();
        if (this.fenceChecker) this.fenceChecker(ctx.scope, ctx.fence, ctx.requiredOperation);
        this.#checkBarriers(ctx.scope, targetViews);
        this.#checkDescriptorDigest(ctx.moduleId, ctx.storeIncarnation, ctx.descriptorDigest);
        this.#resolveDescriptor(ctx.moduleId, ctx.storeIncarnation, descriptorOf(ctx));

        const result = body(scopeKey);

        if (this.pendingFailures > 0) {
          this.pendingFailures -= 1;
          throw new StorageUnavailableError('injected commit failure');
        }
        if (this.fenceChecker) this.fenceChecker(ctx.scope, ctx.fence, ctx.requiredOperation);
        this.#checkBarriers(ctx.scope, targetViews);
        this.engine.assertOwnership();
        this.engine.db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          this.engine.db.exec('ROLLBACK');
        } catch {
          /* already rolled back */
        }
        throw error;
      }
    });
  }

  #read<T>(ctx: QualifiedAuthorityReadContext, requiredViews: readonly string[], body: (scopeKey: string) => T): Promise<T> {
    const scopeKey = this.#scopeKey(ctx.moduleId, ctx.storeIncarnation, ctx.scope);
    return this.scheduler.schedule('hot', async () => {
      this.engine.assertOwnership();
      await ctx.assertReadAuthority(requiredViews);
      this.#checkBarriers(ctx.scope, requiredViews);
      this.#resolveDescriptor(ctx.moduleId, ctx.storeIncarnation, ctx.descriptor);
      return body(scopeKey);
    });
  }

  #readWrite<T>(
    ctx: QualifiedAuthorityReadContext,
    requiredViews: readonly string[],
    body: () => Promise<T> | T,
  ): Promise<T> {
    return this.scheduler.schedule('hot', async () => {
      this.engine.assertOwnership();
      await ctx.assertReadAuthority(requiredViews);
      this.#beginImmediate();
      try {
        this.engine.assertOwnership();
        this.#checkBarriers(ctx.scope, requiredViews);
        this.#resolveDescriptor(ctx.moduleId, ctx.storeIncarnation, ctx.descriptor);
        const result = await body();
        this.#checkBarriers(ctx.scope, requiredViews);
        this.engine.assertOwnership();
        this.engine.db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          this.engine.db.exec('ROLLBACK');
        } catch {
          /* already rolled back */
        }
        throw error;
      }
    });
  }

  #lookupViewRegistry(
    scopeKey: string,
    view: string,
  ): { readonly viewRef: string; readonly view: string; readonly privacy: 'committed' | 'private' } | undefined {
    const row = this.engine.db
      .prepare('SELECT view_ref AS viewRef, view_name AS view, privacy FROM cm_gen_view_registry WHERE scope_key = ? AND view_name = ?')
      .get(scopeKey, view) as { viewRef: string; view: string; privacy: 'committed' | 'private' } | undefined;
    return row;
  }

  #ensureViewRegistry(
    scopeKey: string,
    view: string,
    descriptor: GenerationDescriptorConfig | null,
  ): { readonly viewRef: string; readonly view: string; readonly privacy: 'committed' | 'private' } {
    const valid = checkName(view, 'view');
    const existing = this.#lookupViewRegistry(scopeKey, valid);
    if (existing) return existing;
    const privacy: 'committed' | 'private' =
      descriptor?.privateViewPrefixes.some((p) => valid.startsWith(p)) === true ? 'private' : 'committed';
    const viewRef = issue('view');
    this.engine.db
      .prepare('INSERT INTO cm_gen_view_registry(scope_key, view_name, view_ref, privacy) VALUES(?, ?, ?, ?)')
      .run(scopeKey, valid, viewRef, privacy);
    if (privacy === 'private') {
      this.#ensurePrivateKey(scopeKey, viewRef);
    }
    return { viewRef, view: valid, privacy };
  }

  #viewNameForRef(scopeKey: string, viewRef: string): string | undefined {
    const row = this.engine.db
      .prepare('SELECT view_name AS view FROM cm_gen_view_registry WHERE scope_key = ? AND view_ref = ?')
      .get(scopeKey, viewRef) as { view: string } | undefined;
    return row?.view;
  }

  #isPrivateViewRef(scopeKey: string, viewRef: string): boolean {
    const row = this.engine.db
      .prepare('SELECT privacy FROM cm_gen_view_registry WHERE scope_key = ? AND view_ref = ?')
      .get(scopeKey, viewRef) as { privacy: string } | undefined;
    return row?.privacy === 'private';
  }

  #readView(
    scopeKey: string,
    view: string,
  ): { generation: string | null; version: number; metadata: string | null; frontier: Record<string, DecimalCounter> } {
    const valid = checkName(view, 'view');
    const row = this.engine.db
      .prepare(
        'SELECT generation, version, metadata, metadata_sealed AS metadataSealed, frontier_json AS frontierJson FROM cm_gen_views WHERE scope_key = ? AND view_name = ?',
      )
      .get(scopeKey, valid) as
      | { generation: string | null; version: number; metadata: string | null; metadataSealed: number; frontierJson: string }
      | undefined;
    if (!row) return { generation: null, version: 0, metadata: null, frontier: {} };
    let metadata = row.metadata;
    if (metadata !== null && Number(row.metadataSealed) === 1) {
      const reg = this.#lookupViewRegistry(scopeKey, valid);
      if (!reg) {
        throw new StorageUnavailableError('missing private view registry for sealed metadata');
      }
      metadata = unsealPrivateValue(this.#requirePrivateKey(scopeKey, reg.viewRef), metadata);
    }
    return {
      generation: row.generation,
      version: Number(row.version),
      metadata,
      frontier: JSON.parse(row.frontierJson) as Record<string, DecimalCounter>,
    };
  }

  #readGenRow(scopeKey: string, generation: string): GenDbRow | undefined {
    return this.engine.db
      .prepare('SELECT * FROM cm_gen_generations WHERE scope_key = ? AND generation = ?')
      .get(scopeKey, generation) as GenDbRow | undefined;
  }

  #liveRow(scopeKey: string, handle: GenerationHandle): GenDbRow {
    const id = checkName(handle?.generation, 'generation');
    const row = this.#readGenRow(scopeKey, id);
    if (!row || row.view_name !== handle.view) throw new StorageNotFoundError('unknown generation');
    if (row.base_generation !== handle.base?.generation || Number(row.base_pointer_version) !== handle.base?.pointerVersion) {
      throw new StorageInvalidCommandError('generation handle does not match the kernel record');
    }
    return row;
  }

  #readE1(scopeKey: string, generation: string): GenerationLifecycleEvidence | undefined {
    const row = this.engine.db
      .prepare('SELECT * FROM cm_gen_e1 WHERE scope_key = ? AND generation = ?')
      .get(scopeKey, generation) as E1DbRow | undefined;
    if (!row) return undefined;
    return {
      generation: row.generation,
      viewRef: row.view_ref,
      lineage: row.lineage,
      base: { generation: row.base_generation, pointerVersion: Number(row.base_pointer_version) },
      state: row.state,
      retention: row.retention,
      retirement: row.retirement_json !== null ? (JSON.parse(row.retirement_json) as GenerationRetirement) : null,
    };
  }

  #readE1l(scopeKey: string, lineage: string): GenerationLineageEvidence | undefined {
    const row = this.engine.db
      .prepare('SELECT * FROM cm_gen_e1l WHERE scope_key = ? AND lineage = ?')
      .get(scopeKey, lineage) as E1lDbRow | undefined;
    if (!row) return undefined;
    return {
      lineage: row.lineage,
      viewRef: row.view_ref,
      tip: row.tip,
      steps: Number(row.steps),
      binding: row.binding,
      purged: row.purged,
    };
  }

  #producerOfLineage(scopeKey: string, lineage: string): string | null {
    const row = this.engine.db
      .prepare(
        'SELECT producer_id AS producerId, view_ref AS viewRef, privacy, sealed_producer AS sealedProducer FROM cm_gen_producers WHERE scope_key = ? AND lineage = ?',
      )
      .get(scopeKey, lineage) as
      | { producerId: string; viewRef: string; privacy: string; sealedProducer: string | null }
      | undefined;
    if (!row) return null;
    if (row.privacy === 'private' && row.sealedProducer !== null) {
      return unsealPrivateValue(this.#requirePrivateKey(scopeKey, row.viewRef), row.sealedProducer);
    }
    return row.producerId;
  }

  #findCanonicalRecord(scopeKey: string, key: string): string | undefined {
    const committed = this.engine.db
      .prepare('SELECT value_text AS valueText FROM cm_gen_canonical_records WHERE scope_key = ? AND record_key = ?')
      .get(scopeKey, key) as { valueText: string } | undefined;
    if (committed !== undefined) return committed.valueText;
    const priv = this.engine.db
      .prepare('SELECT value_text AS valueText FROM cm_gen_private_canonical_records WHERE scope_key = ? AND record_key = ? LIMIT 1')
      .get(scopeKey, key) as { valueText: string } | undefined;
    return priv?.valueText;
  }

  #hasCommittedCanonical(scopeKey: string, key: string): boolean {
    const row = this.engine.db
      .prepare('SELECT 1 AS present FROM cm_gen_canonical_records WHERE scope_key = ? AND record_key = ?')
      .get(scopeKey, key) as { present: number } | undefined;
    return row !== undefined;
  }

  #hasOwnPrivateCanonical(scopeKey: string, viewRef: string, key: string): boolean {
    const row = this.engine.db
      .prepare('SELECT 1 AS present FROM cm_gen_private_canonical_records WHERE scope_key = ? AND view_ref = ? AND record_key = ?')
      .get(scopeKey, viewRef, key) as { present: number } | undefined;
    return row !== undefined;
  }

  // ---- GenerationBackendPort methods ----

  beginGeneration(ctx: QualifiedAuthorityCommitContext, view: string, options: GenerationBeginOptions): Promise<GenerationHandle> {
    const targetViews = typeof view === 'string' && view.length > 0 ? [view] : [];
    return this.#commit(ctx, targetViews, 'hot', (scopeKey) => {
      const descriptor = descriptorOf(ctx);
      const validView = checkName(view, 'view');
      const reg = this.#ensureViewRegistry(scopeKey, validView, descriptor);
      const current = this.#readView(scopeKey, validView);

      const producer = options?.producerGenerationId;
      if (producer !== undefined) {
        checkName(producer, 'producerGenerationId');
        let existingProd = this.engine.db
          .prepare('SELECT lineage FROM cm_gen_producers WHERE scope_key = ? AND producer_id = ?')
          .get(scopeKey, producer) as { lineage: string } | undefined;
        if (!existingProd) {
          const privKeys = this.engine.db
            .prepare('SELECT view_ref AS viewRef, key_hex AS keyHex FROM cm_gen_private_keys WHERE scope_key = ?')
            .all(scopeKey) as unknown as readonly { viewRef: string; keyHex: string }[];
          for (const pk of privKeys) {
            const keyedId = hmacSha256(Buffer.from(pk.keyHex, 'hex'), `producer:${producer}`);
            const candidate = this.engine.db
              .prepare('SELECT lineage FROM cm_gen_producers WHERE scope_key = ? AND view_ref = ? AND producer_id = ?')
              .get(scopeKey, pk.viewRef, keyedId) as { lineage: string } | undefined;
            if (candidate) {
              existingProd = candidate;
              break;
            }
          }
        }
        if (existingProd) {
          const existingLineage = this.#readE1l(scopeKey, existingProd.lineage);
          if (existingLineage?.binding === 'active') {
            throw new StorageIdempotencyConflictError('producer generation is bound to a live lineage');
          }
          if (existingLineage?.binding === 'consumed') {
            throw new StorageIdempotencyConflictError('producer generation already published');
          }
        }
      }

      const id = issue('gen');
      const base: GenerationBase = { generation: current.generation, pointerVersion: current.version };
      this.engine.db
        .prepare(
          `INSERT INTO cm_gen_generations(
             scope_key, generation, view_name, view_ref, state,
             base_generation, base_pointer_version, sealed, corrupted
           ) VALUES(?, ?, ?, ?, 'staging', ?, ?, 0, 0)`,
        )
        .run(scopeKey, id, validView, reg.viewRef, base.generation, base.pointerVersion);

      this.engine.db
        .prepare(
          `INSERT INTO cm_gen_e1(
             scope_key, generation, view_ref, lineage, base_generation, base_pointer_version,
             state, retention, retirement_json
           ) VALUES(?, ?, ?, ?, ?, ?, 'staging', 'retained', NULL)`,
        )
        .run(scopeKey, id, reg.viewRef, id, base.generation, base.pointerVersion);

      this.engine.db
        .prepare(
          `INSERT INTO cm_gen_e1l(scope_key, lineage, view_ref, tip, steps, binding, purged)
           VALUES(?, ?, ?, ?, 0, ?, NULL)`,
        )
        .run(scopeKey, id, reg.viewRef, id, producer !== undefined ? 'active' : 'unbound');

      if (producer !== undefined) {
        const privKey = reg.privacy === 'private' ? this.#ensurePrivateKey(scopeKey, reg.viewRef) : null;
        const storedProducerId = privKey ? hmacSha256(privKey, `producer:${producer}`) : producer;
        const sealedProducer = privKey ? sealPrivateValue(privKey, producer) : null;
        this.engine.db
          .prepare(
            `INSERT INTO cm_gen_producers(scope_key, producer_id, lineage, view_ref, privacy, sealed_producer)
             VALUES(?, ?, ?, ?, ?, ?)
             ON CONFLICT(scope_key, producer_id) DO UPDATE SET
               lineage = excluded.lineage,
               view_ref = excluded.view_ref,
               privacy = excluded.privacy,
               sealed_producer = excluded.sealed_producer`,
          )
          .run(scopeKey, storedProducerId, id, reg.viewRef, reg.privacy, sealedProducer);
      }
      return handleOf(validView, id, base);
    });
  }

  stageGeneration(ctx: QualifiedAuthorityCommitContext, handle: GenerationHandle, input: GenerationStageInput): Promise<void> {
    const targetViews = typeof handle?.view === 'string' && handle.view.length > 0 ? [handle.view] : [];
    return this.#commit(ctx, targetViews, 'hot', (scopeKey) => {
      const descriptor = descriptorOf(ctx);
      const row = this.#liveRow(scopeKey, handle);
      if (row.state !== 'staging') throw new StorageInvalidCommandError('generation input is frozen');

      const records = JSON.parse(row.records_json) as Record<string, string | null>;
      const projections = JSON.parse(row.projections_json) as Record<string, string | null>;
      const memberships = JSON.parse(row.memberships_json) as Record<string, boolean>;
      const relationships = JSON.parse(row.relationships_json) as Record<string, StoredRelationship>;
      const stamps = JSON.parse(row.stamps_json) as Record<string, DecimalCounter>;
      const frontierDomains = input.observationFrontier?.domains ?? {};

      const applyStamp = (entryKey: string, domain: string | undefined): void => {
        if (domain === undefined) return;
        const incoming = own(frontierDomains, domain);
        const existing = own(stamps, entryKey);
        if (incoming === undefined) {
          delete stamps[entryKey];
          return;
        }
        if (existing !== undefined && BigInt(incoming) < BigInt(existing)) {
          throw new StorageInvalidCommandError('observation frontier stamp cannot decrease');
        }
        stamps[entryKey] = incoming;
      };

      for (const [k, v] of Object.entries(input.records ?? {})) {
        records[k] = v;
        applyStamp(`r:${k}`, domainForRecord(descriptor, k));
      }
      for (const [k, v] of Object.entries(input.projections ?? {})) {
        projections[k] = v;
        applyStamp(`p:${k}`, domainForProjection(descriptor, k));
      }
      for (const [k, v] of Object.entries(input.memberships ?? {})) {
        memberships[k] = v;
        applyStamp(`m:${k}`, domainForMembership(descriptor, k));
      }
      for (const rel of input.relationships ?? []) {
        const key = relIdentity(rel);
        relationships[key] = { kind: rel.kind, relation: rel.relation, from: rel.from, to: rel.to };
        applyStamp(`l:${key}`, domainForRelationship(descriptor, rel.relation));
      }

      this.engine.db
        .prepare(
          `UPDATE cm_gen_generations
           SET records_json = ?, projections_json = ?, memberships_json = ?, relationships_json = ?, stamps_json = ?
           WHERE scope_key = ? AND generation = ?`,
        )
        .run(
          JSON.stringify(records),
          JSON.stringify(projections),
          JSON.stringify(memberships),
          JSON.stringify(relationships),
          JSON.stringify(stamps),
          scopeKey,
          handle.generation,
        );
    });
  }

  sealGenerationStep(
    ctx: QualifiedAuthorityCommitContext,
    handle: GenerationHandle,
    budget: number,
  ): Promise<{ readonly state: GenerationState; readonly remaining: number }> {
    const targetViews = typeof handle?.view === 'string' && handle.view.length > 0 ? [handle.view] : [];
    return this.#commit(ctx, targetViews, 'hot', (scopeKey) => {
      const descriptor = descriptorOf(ctx);
      const row = this.#liveRow(scopeKey, handle);
      const current = this.#readView(scopeKey, row.view_name);

      const records = JSON.parse(row.records_json) as Record<string, string | null>;
      const canonicalRefs = JSON.parse(row.canonical_refs_json) as string[];
      const projections = JSON.parse(row.projections_json) as Record<string, string | null>;
      const memberships = JSON.parse(row.memberships_json) as Record<string, boolean>;
      const relationships = JSON.parse(row.relationships_json) as Record<string, StoredRelationship>;
      const stamps = JSON.parse(row.stamps_json) as Record<string, DecimalCounter>;
      const minStamp = JSON.parse(row.min_stamp_json) as Record<string, DecimalCounter>;

      let state: GenerationState = row.state;
      let frozen: string[] = row.frozen_json !== null ? (JSON.parse(row.frozen_json) as string[]) : [];
      let frozenValues: Record<string, string | boolean | null> = JSON.parse(row.frozen_values_json) as Record<
        string,
        string | boolean | null
      >;
      let sealed = Number(row.sealed);

      if (state === 'staging') {
        state = 'sealing';
        frozen = [
          ...Object.keys(records).map((k) => `r:${k}`),
          ...Object.keys(projections).map((k) => `p:${k}`),
          ...Object.keys(memberships).map((k) => `m:${k}`),
          ...Object.keys(relationships).map((k) => `l:${k}`),
        ].sort();
        frozenValues = {};
        for (const entry of frozen) {
          const kind = entry.slice(0, 2);
          const key = entry.slice(2);
          if (kind === 'r:') frozenValues[entry] = records[key] ?? null;
          else if (kind === 'p:') frozenValues[entry] = projections[key] ?? null;
          else if (kind === 'm:') frozenValues[entry] = memberships[key]!;
          else frozenValues[entry] = relationships[key]!.kind;
        }
      }
      if (state !== 'sealing' && state !== 'sealed') {
        throw new StorageInvalidCommandError(`cannot seal a ${state} generation`);
      }

      const baseRow = row.base_generation !== null ? this.#readGenRow(scopeKey, row.base_generation) : undefined;
      const baseContent: Record<string, string> =
        baseRow?.content_json !== null && baseRow?.content_json !== undefined
          ? (JSON.parse(baseRow.content_json) as Record<string, string>)
          : {};
      const hasEffectiveRecord = (key: string): boolean => {
        if (Object.hasOwn(records, key)) return records[key] !== null;
        if (canonicalRefs.includes(key)) return true;
        return Object.hasOwn(baseContent, key);
      };

      const slice = frozen.slice(sealed, sealed + budget);
      for (const entry of slice) {
        const kind = entry.slice(0, 2);
        const key = entry.slice(2);
        const expectedFrozen = frozenValues[entry];

        let domain: string | undefined;
        if (kind === 'r:') {
          if (!Object.hasOwn(records, key)) throw new StorageInvalidCommandError('sealed input changed');
          const val = records[key];
          if (val !== expectedFrozen) throw new StorageInvalidCommandError('sealed input changed');
          if (val === null) {
            const rule = matchRecordRule(descriptor, key);
            if (!descriptor || rule?.mutability !== 'mutable-visibility') {
              throw new StorageInvalidCommandError('sealed input changed');
            }
          } else if (typeof val !== 'string') {
            throw new StorageInvalidCommandError('sealed input changed');
          }
          domain = domainForRecord(descriptor, key);
        } else if (kind === 'p:') {
          if (!Object.hasOwn(projections, key)) throw new StorageInvalidCommandError('sealed input changed');
          const val = projections[key];
          if (val !== expectedFrozen) throw new StorageInvalidCommandError('sealed input changed');
          if (val === null) {
            const rule = matchProjectionRule(descriptor, key);
            if (!descriptor || !descriptor.allowMutableProjectionTombstones || !rule?.allowTombstone) {
              throw new StorageInvalidCommandError('sealed input changed');
            }
          } else if (typeof val !== 'string') {
            throw new StorageInvalidCommandError('sealed input changed');
          }
          domain = domainForProjection(descriptor, key);
          if (descriptor && val !== null) {
            for (const recRule of descriptor.recordRules) {
              for (const depProj of recRule.dependentProjections ?? []) {
                if (key.startsWith(depProj)) {
                  const suffix = key.slice(depProj.length);
                  const expectedRecordKey = `${recRule.prefix}${suffix}`;
                  if (!hasEffectiveRecord(expectedRecordKey)) {
                    throw new StorageInvalidCommandError(`inconsistent dependent projection: ${key}`);
                  }
                }
              }
            }
          }
        } else if (kind === 'm:') {
          if (!Object.hasOwn(memberships, key)) throw new StorageInvalidCommandError('sealed input changed');
          const val = memberships[key];
          if (typeof val !== 'boolean' || val !== expectedFrozen) {
            throw new StorageInvalidCommandError('sealed input changed');
          }
          if (val === false) {
            const mRule = matchMembershipRule(descriptor, key);
            const rRule = matchRecordRule(descriptor, key);
            const allowed = mRule ? mRule.allowRemoval : rRule?.mutability === 'mutable-visibility';
            if (!descriptor || !allowed) throw new StorageInvalidCommandError('sealed input changed');
          }
          domain = domainForMembership(descriptor, key);
        } else if (kind === 'l:') {
          if (!Object.hasOwn(relationships, key)) throw new StorageInvalidCommandError('sealed input changed');
          const rel = relationships[key]!;
          if (rel.kind !== expectedFrozen || (rel.kind !== 'add' && rel.kind !== 'remove')) {
            throw new StorageInvalidCommandError('sealed input changed');
          }
          const relRule = matchRelationshipRule(descriptor, rel.relation);
          if (!descriptor || !relRule) throw new StorageInvalidCommandError('sealed input changed');
          if (rel.kind === 'remove' && relRule.mutability === 'immutable-canonical') {
            throw new StorageInvalidCommandError('sealed input changed');
          }
          domain = domainForRelationship(descriptor, rel.relation);
          if (rel.kind === 'add') {
            if (Object.hasOwn(records, rel.from) && records[rel.from] === null) {
              throw new StorageInvalidCommandError(`inconsistent relationship endpoint: ${rel.from}`);
            }
            if (Object.hasOwn(records, rel.to) && records[rel.to] === null) {
              throw new StorageInvalidCommandError(`inconsistent relationship endpoint: ${rel.to}`);
            }
          }
        } else {
          throw new StorageInvalidCommandError('sealed input changed');
        }

        if (domain !== undefined) {
          const w = own(stamps, entry);
          const publishedFrontier = own(current.frontier, domain);
          if (w === undefined) {
            if (publishedFrontier !== undefined) {
              throw new StorageCasConflictError('stale observation frontier');
            }
            throw new StorageInvalidCommandError(`missing observation frontier stamp for domain ${domain}`);
          }
          if (publishedFrontier !== undefined && BigInt(publishedFrontier) > BigInt(w)) {
            throw new StorageCasConflictError('stale observation frontier');
          }
          const prevMin = own(minStamp, domain);
          if (prevMin === undefined || BigInt(w) < BigInt(prevMin)) {
            minStamp[domain] = w;
          }
        }
      }

      sealed += slice.length;
      if (sealed === frozen.length) {
        state = 'sealed';
      }

      this.engine.db
        .prepare(
          `UPDATE cm_gen_generations
           SET state = ?, frozen_json = ?, frozen_values_json = ?, sealed = ?, min_stamp_json = ?
           WHERE scope_key = ? AND generation = ?`,
        )
        .run(state, JSON.stringify(frozen), JSON.stringify(frozenValues), sealed, JSON.stringify(minStamp), scopeKey, handle.generation);
      this.engine.db
        .prepare('UPDATE cm_gen_e1 SET state = ? WHERE scope_key = ? AND generation = ?')
        .run(state, scopeKey, handle.generation);

      return { state, remaining: frozen.length - sealed };
    });
  }

  publishGeneration(
    ctx: QualifiedAuthorityCommitContext,
    handle: GenerationHandle,
    input: { readonly metadata: string },
  ): Promise<GenerationReceipt> {
    const targetViews = typeof handle?.view === 'string' && handle.view.length > 0 ? [handle.view] : [];
    return this.#commit(ctx, targetViews, 'hot', (scopeKey) => {
      const descriptor = descriptorOf(ctx);
      const row = this.#liveRow(scopeKey, handle);
      const e1 = this.#readE1(scopeKey, handle.generation)!;
      const e1l = this.#readE1l(scopeKey, e1.lineage)!;
      const reg = this.#lookupViewRegistry(scopeKey, row.view_name);

      // Rule 3.5 & 8.2 order: state -> metadata -> frontier -> base CAS
      if (row.state !== 'sealed') throw new StorageInvalidCommandError('only a sealed generation publishes');
      if (typeof input?.metadata !== 'string') throw new StorageInvalidCommandError('publication requires metadata');

      const current = this.#readView(scopeKey, row.view_name);
      const minStamp = JSON.parse(row.min_stamp_json) as Record<string, DecimalCounter>;
      for (const [domain, ms] of Object.entries(minStamp)) {
        const currentFrontier = own(current.frontier, domain);
        if (currentFrontier !== undefined && BigInt(currentFrontier) > BigInt(ms)) {
          throw new StorageCasConflictError('stale observation frontier');
        }
      }
      if (current.generation !== row.base_generation || current.version !== Number(row.base_pointer_version)) {
        throw new StorageCasConflictError('stale generation base');
      }

      const records = JSON.parse(row.records_json) as Record<string, string | null>;
      const canonicalRefs = JSON.parse(row.canonical_refs_json) as string[];
      const projections = JSON.parse(row.projections_json) as Record<string, string | null>;
      const memberships = JSON.parse(row.memberships_json) as Record<string, boolean>;
      const relationships = JSON.parse(row.relationships_json) as Record<string, StoredRelationship>;
      const stamps = JSON.parse(row.stamps_json) as Record<string, DecimalCounter>;

      if (descriptor) {
        for (const [k, v] of Object.entries(records)) {
          if (v !== null && matchRecordRule(descriptor, k)?.mutability === 'immutable-canonical') {
            const existingCanonical = this.#findCanonicalRecord(scopeKey, k);
            if (existingCanonical !== undefined && existingCanonical !== v) {
              throw new StorageIdempotencyConflictError(`immutable-canonical byte conflict: ${k}`);
            }
          }
        }
      }

      const previous = current.generation !== null ? this.#readGenRow(scopeKey, current.generation) : undefined;
      if (previous && current.generation !== null) {
        this.engine.db
          .prepare("UPDATE cm_gen_generations SET state = 'superseded' WHERE scope_key = ? AND generation = ?")
          .run(scopeKey, current.generation);
        this.engine.db
          .prepare("UPDATE cm_gen_e1 SET state = 'superseded' WHERE scope_key = ? AND generation = ?")
          .run(scopeKey, current.generation);
      }

      const content: Record<string, string> =
        previous?.content_json !== null && previous?.content_json !== undefined
          ? (JSON.parse(previous.content_json) as Record<string, string>)
          : {};
      const deltaRecords: Record<string, string | null> = { ...records };

      const upsertCommittedCanonical = this.engine.db.prepare(
        `INSERT INTO cm_gen_canonical_records(scope_key, record_key, value_text)
         VALUES(?, ?, ?)
         ON CONFLICT(scope_key, record_key) DO UPDATE SET value_text = excluded.value_text`,
      );
      const upsertPrivateCanonical = this.engine.db.prepare(
        `INSERT INTO cm_gen_private_canonical_records(scope_key, view_ref, record_key, value_text)
         VALUES(?, ?, ?, ?)
         ON CONFLICT(scope_key, view_ref, record_key) DO UPDATE SET value_text = excluded.value_text`,
      );

      for (const k of canonicalRefs) {
        const committedVal = this.engine.db
          .prepare('SELECT value_text AS v FROM cm_gen_canonical_records WHERE scope_key = ? AND record_key = ?')
          .get(scopeKey, k) as { v: string } | undefined;
        const privVal =
          committedVal ??
          (this.engine.db
            .prepare('SELECT value_text AS v FROM cm_gen_private_canonical_records WHERE scope_key = ? AND view_ref = ? AND record_key = ?')
            .get(scopeKey, row.view_ref, k) as { v: string } | undefined);
        if (privVal !== undefined) {
          content[k] = privVal.v;
          if (!Object.hasOwn(deltaRecords, k)) deltaRecords[k] = privVal.v;
          if (reg?.privacy === 'private') {
            if (!committedVal) upsertPrivateCanonical.run(scopeKey, row.view_ref, k, privVal.v);
          } else {
            upsertCommittedCanonical.run(scopeKey, k, privVal.v);
          }
        }
      }

      for (const [k, v] of Object.entries(records)) {
        if (v === null) {
          delete content[k];
        } else {
          content[k] = v;
          if (matchRecordRule(descriptor, k)?.mutability === 'immutable-canonical') {
            if (reg?.privacy === 'private') {
              if (!this.#hasCommittedCanonical(scopeKey, k)) {
                upsertPrivateCanonical.run(scopeKey, row.view_ref, k, v);
              }
            } else {
              upsertCommittedCanonical.run(scopeKey, k, v);
            }
          }
        }
      }

      const contentProjections: Record<string, string> =
        previous?.content_projections_json !== null && previous?.content_projections_json !== undefined
          ? (JSON.parse(previous.content_projections_json) as Record<string, string>)
          : {};
      for (const [k, v] of Object.entries(projections)) {
        if (v === null) delete contentProjections[k];
        else contentProjections[k] = v;
      }

      const contentMemberships: Record<string, boolean> = {
        ...(previous?.content_memberships_json !== null && previous?.content_memberships_json !== undefined
          ? (JSON.parse(previous.content_memberships_json) as Record<string, boolean>)
          : {}),
        ...memberships,
      };

      const contentRelationships: Record<string, StoredRelationship> =
        previous?.content_relationships_json !== null && previous?.content_relationships_json !== undefined
          ? (JSON.parse(previous.content_relationships_json) as Record<string, StoredRelationship>)
          : {};
      for (const [k, rel] of Object.entries(relationships)) {
        if (rel.kind === 'add') contentRelationships[k] = rel;
        else delete contentRelationships[k];
      }

      // Rule 3.6: untouched-domain preservation
      const nextFrontier: Record<string, DecimalCounter> = { ...current.frontier };
      const maxDomainStamp: Record<string, DecimalCounter> = {};
      for (const [entry, stamp] of Object.entries(stamps)) {
        const kind = entry.slice(0, 2);
        const key = entry.slice(2);
        let domain: string | undefined;
        if (kind === 'r:') domain = domainForRecord(descriptor, key);
        else if (kind === 'p:') domain = domainForProjection(descriptor, key);
        else if (kind === 'm:') domain = domainForMembership(descriptor, key);
        else if (kind === 'l:') {
          const rel = own(relationships, key);
          domain = rel ? domainForRelationship(descriptor, rel.relation) : undefined;
        }
        if (domain !== undefined) {
          const prev = own(maxDomainStamp, domain);
          if (prev === undefined || BigInt(stamp) > BigInt(prev)) maxDomainStamp[domain] = stamp;
        }
      }
      for (const [domain, stamp] of Object.entries(maxDomainStamp)) {
        const cur = own(nextFrontier, domain);
        if (cur === undefined || BigInt(stamp) > BigInt(cur)) nextFrontier[domain] = stamp;
      }

      const nextVersion = current.version + 1;
      const receiptId = issue('receipt');
      const receipt: GenerationReceipt = {
        receipt: receiptId,
        view: row.view_name,
        generation: handle.generation,
        pointerVersion: nextVersion,
      };

      this.engine.db
        .prepare(
          `UPDATE cm_gen_generations
           SET state = 'published', pointer_version = ?,
               content_json = ?, content_projections_json = ?,
               content_memberships_json = ?, content_relationships_json = ?
           WHERE scope_key = ? AND generation = ?`,
        )
        .run(
          nextVersion,
          JSON.stringify(content),
          JSON.stringify(contentProjections),
          JSON.stringify(contentMemberships),
          JSON.stringify(contentRelationships),
          scopeKey,
          handle.generation,
        );

      this.engine.db
        .prepare(
          `INSERT INTO cm_gen_deltas(
             scope_key, generation, view_name, pointer_version, base_generation, base_pointer_version,
             records_json, memberships_json, projections_json, relationships_json
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope_key, generation) DO UPDATE SET
             pointer_version = excluded.pointer_version,
             records_json = excluded.records_json,
             memberships_json = excluded.memberships_json,
             projections_json = excluded.projections_json,
             relationships_json = excluded.relationships_json`,
        )
        .run(
          scopeKey,
          handle.generation,
          row.view_name,
          nextVersion,
          row.base_generation,
          Number(row.base_pointer_version),
          JSON.stringify(deltaRecords),
          JSON.stringify(memberships),
          JSON.stringify(Object.keys(projections)),
          JSON.stringify(relationships),
        );

      this.engine.db
        .prepare("UPDATE cm_gen_e1 SET state = 'published' WHERE scope_key = ? AND generation = ?")
        .run(scopeKey, handle.generation);
      if (e1l.binding === 'active') {
        this.engine.db
          .prepare("UPDATE cm_gen_e1l SET binding = 'consumed' WHERE scope_key = ? AND lineage = ?")
          .run(scopeKey, e1.lineage);
      }

      const privMetaKey = reg?.privacy === 'private' ? this.#ensurePrivateKey(scopeKey, reg.viewRef) : null;
      const storedMetadata = privMetaKey ? sealPrivateValue(privMetaKey, input.metadata) : input.metadata;
      const metadataSealed = privMetaKey ? 1 : 0;

      this.engine.db
        .prepare(
          `INSERT INTO cm_gen_views(scope_key, view_name, generation, version, metadata, metadata_sealed, frontier_json)
           VALUES(?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope_key, view_name) DO UPDATE SET
             generation = excluded.generation,
             version = excluded.version,
             metadata = excluded.metadata,
             metadata_sealed = excluded.metadata_sealed,
             frontier_json = excluded.frontier_json`,
        )
        .run(scopeKey, row.view_name, handle.generation, nextVersion, storedMetadata, metadataSealed, JSON.stringify(nextFrontier));

      this.engine.db
        .prepare(
          `INSERT INTO cm_gen_receipts(scope_key, view_name, generation, receipt, pointer_version)
           VALUES(?, ?, ?, ?, ?)`,
        )
        .run(scopeKey, row.view_name, handle.generation, receiptId, nextVersion);

      this.engine.db
        .prepare(
          `INSERT INTO cm_gen_journal(scope_key, view_name, pointer_version, generation, receipt)
           VALUES(?, ?, ?, ?, ?)`,
        )
        .run(scopeKey, row.view_name, nextVersion, handle.generation, receiptId);

      return Object.freeze({ ...receipt });
    });
  }

  abortGeneration(ctx: QualifiedAuthorityCommitContext, handle: GenerationHandle): Promise<void> {
    const targetViews = typeof handle?.view === 'string' && handle.view.length > 0 ? [handle.view] : [];
    return this.#commit(ctx, targetViews, 'hot', (scopeKey) => {
      const row = this.#liveRow(scopeKey, handle);
      if (!['staging', 'sealing', 'sealed'].includes(row.state)) {
        throw new StorageInvalidCommandError(`cannot abort a ${row.state} generation`);
      }
      const e1 = this.#readE1(scopeKey, handle.generation)!;
      const e1l = this.#readE1l(scopeKey, e1.lineage)!;
      this.engine.db
        .prepare("UPDATE cm_gen_generations SET state = 'aborted' WHERE scope_key = ? AND generation = ?")
        .run(scopeKey, handle.generation);
      this.engine.db
        .prepare("UPDATE cm_gen_e1 SET state = 'aborted', retirement_json = ? WHERE scope_key = ? AND generation = ?")
        .run(JSON.stringify({ kind: 'aborted' }), scopeKey, handle.generation);

      if (e1l.tip === handle.generation && e1l.binding === 'active') {
        this.engine.db
          .prepare("UPDATE cm_gen_e1l SET binding = 'released' WHERE scope_key = ? AND lineage = ?")
          .run(scopeKey, e1.lineage);
        this.engine.db
          .prepare('DELETE FROM cm_gen_producers WHERE scope_key = ? AND lineage = ?')
          .run(scopeKey, e1.lineage);
      }
    });
  }

  rebaseGeneration(
    ctx: QualifiedAuthorityCommitContext,
    handle: GenerationHandle,
    options: GenerationRebaseOptions,
    effectiveLimits: Readonly<RebaseBackendMaxima>,
  ): Promise<GenerationRebaseResult> {
    const targetViews = typeof handle?.view === 'string' && handle.view.length > 0 ? [handle.view] : [];
    const lane: SqliteWriterLane = (options.guardedRecords?.length ?? 0) > 0 ? 'hot' : 'historical';
    return this.#commit(ctx, targetViews, lane, (scopeKey) => {
      const startMs = Date.now();
      const descriptor = descriptorOf(ctx);
      const id = checkName(handle?.generation, 'generation');
      const liveRow = this.#readGenRow(scopeKey, id);
      let e1: GenerationLifecycleEvidence;

      if (liveRow) {
        if (liveRow.view_name !== handle.view) throw new StorageNotFoundError('unknown generation');
        if (
          liveRow.base_generation !== handle.base?.generation ||
          Number(liveRow.base_pointer_version) !== handle.base?.pointerVersion
        ) {
          throw new StorageInvalidCommandError('generation handle does not match the kernel record');
        }
        e1 = this.#readE1(scopeKey, id)!;
      } else {
        const candidate = this.#readE1(scopeKey, id);
        if (!candidate || candidate.retirement?.kind !== 'rebased') {
          throw new StorageNotFoundError('unknown generation');
        }
        const lineage = this.#readE1l(scopeKey, candidate.lineage)!;
        if (lineage.purged === null) {
          const reg = this.#lookupViewRegistry(scopeKey, handle.view);
          if (!reg || reg.viewRef !== candidate.viewRef) {
            throw new StorageNotFoundError('unknown generation');
          }
        }
        if (
          candidate.base.generation !== handle.base?.generation ||
          candidate.base.pointerVersion !== handle.base?.pointerVersion
        ) {
          throw new StorageInvalidCommandError('generation handle does not match the kernel record');
        }
        e1 = candidate;
      }

      const e1l = this.#readE1l(scopeKey, e1.lineage)!;
      const isPrivatePredecessor = e1l.purged === 'private' || this.#isPrivateViewRef(scopeKey, e1.viewRef);
      const computeDigest = (producerEffective: string | null): string => {
        const guardedRecords = [...new Set(options.guardedRecords ?? [])].sort(cmp);
        const coupledGroups = (options.coupledGroups ?? [])
          .map((group) =>
            [...group]
              .map((t) => ({ kind: t.kind, key: t.key }))
              .sort((a, b) => cmp(a.kind, b.kind) || cmp(a.key, b.key)),
          )
          .sort((a, b) => cmp(canonicalJcs(a), canonicalJcs(b)));
        const payload = {
          base: { generation: handle.base.generation, pointerVersion: handle.base.pointerVersion },
          coupledGroups,
          guardedRecords,
          maxLineageSteps: options.maxLineageSteps ?? MAX_REBASE_LINEAGE_STEPS,
          predecessor: handle.generation,
          producer: producerEffective,
        };
        const canonical = canonicalJcs(payload);
        if (isPrivatePredecessor) {
          return hmacSha256(this.#requirePrivateKey(scopeKey, e1.viewRef), canonical);
        }
        return sha256(canonical);
      };

      const resolveProducer = (): string | null => {
        const pPred = this.#producerOfLineage(scopeKey, e1.lineage);
        const x = options.producerGenerationId;
        if (x === undefined) return pPred;
        if (pPred === null) throw new StorageInvalidCommandError('producer binding is fixed at begin');
        if (x !== pPred) throw new StorageIdempotencyConflictError('producer generation mismatch');
        return pPred;
      };

      // ---- Recovery path (Rule 2.4) ----
      if (e1.retirement?.kind === 'rebased') {
        const successorId = e1.retirement.successor;
        const S = this.#readE1(scopeKey, successorId)!;
        const T = this.#readE1(scopeKey, e1l.tip)!;
        const tipHandle = T.retention === 'retained' ? handleOf(handle.view, T.generation, T.base) : null;
        const tip: GenerationLineageTip = Object.freeze({
          generation: T.generation,
          state: T.state,
          retention: T.retention,
          retirement: T.retirement as null | { readonly kind: 'aborted' } | { readonly kind: 'purged' },
          handle: tipHandle,
          steps: e1l.steps,
          binding: e1l.binding,
        });

        const retired = (retiredReason: RetiredRebaseReason): RetiredGenerationRebaseResult =>
          Object.freeze({
            outcome: 'retired-unavailable' as const,
            rebasedFrom: handle.generation,
            view: handle.view,
            successor: S.generation,
            successorState: S.state,
            successorRetention: S.retention,
            successorRetirement: S.retirement ? Object.freeze({ ...S.retirement }) : null,
            retiredReason,
            tip,
          });

        if (e1l.purged === 'private') return retired('private-disposed');

        const pEff = resolveProducer();
        const digest = computeDigest(pEff);
        const e2 = this.engine.db
          .prepare('SELECT semantic_options_digest AS digest FROM cm_gen_e2 WHERE scope_key = ? AND predecessor = ?')
          .get(scopeKey, handle.generation) as { digest: string } | undefined;
        if (!e2 || e2.digest !== digest) {
          throw new StorageIdempotencyConflictError('rebase retry options do not match original step');
        }

        if (S.retirement?.kind === 'rebased') return retired('successor-rebased');
        if (S.retention === 'disposed') return retired('successor-disposed');
        if (S.retention === 'reclaimed') return retired('successor-reclaimed');

        const e3 = this.engine.db
          .prepare(
            `SELECT report_available AS reportAvailable, advanced_steps AS advancedSteps,
                    dropped_records_json AS droppedRecordsJson,
                    dropped_memberships_json AS droppedMembershipsJson,
                    dropped_projections_json AS droppedProjectionsJson,
                    sealed_report AS sealedReport
             FROM cm_gen_e3 WHERE scope_key = ? AND predecessor = ?`,
          )
          .get(scopeKey, handle.generation) as
          | {
              reportAvailable: number;
              advancedSteps: number;
              droppedRecordsJson: string;
              droppedMembershipsJson: string;
              droppedProjectionsJson: string;
              sealedReport: string | null;
            }
          | undefined;
        if (!e3 || Number(e3.reportAvailable) !== 1) return retired('report-pruned');

        let advancedSteps = Number(e3.advancedSteps);
        let droppedRecords = JSON.parse(e3.droppedRecordsJson) as string[];
        let droppedMemberships = JSON.parse(e3.droppedMembershipsJson) as string[];
        let droppedProjections = JSON.parse(e3.droppedProjectionsJson) as string[];
        if (e3.sealedReport !== null) {
          const report = JSON.parse(unsealPrivateValue(this.#requirePrivateKey(scopeKey, e1.viewRef), e3.sealedReport)) as {
            advancedSteps: number;
            droppedRecords: string[];
            droppedMemberships: string[];
            droppedProjections: string[];
          };
          advancedSteps = report.advancedSteps;
          droppedRecords = report.droppedRecords;
          droppedMemberships = report.droppedMemberships;
          droppedProjections = report.droppedProjections;
        }

        return Object.freeze({
          outcome: 'rebased' as const,
          view: handle.view,
          generation: S.generation,
          base: Object.freeze({ generation: S.base.generation, pointerVersion: S.base.pointerVersion }),
          state: S.state,
          retirement: (S.retirement ? Object.freeze({ ...S.retirement }) : null) as null | { readonly kind: 'aborted' },
          rebasedFrom: handle.generation,
          advancedSteps,
          droppedRecords: Object.freeze(droppedRecords),
          droppedMemberships: Object.freeze(droppedMemberships),
          droppedProjections: Object.freeze(droppedProjections),
        });
      }

      // ---- First-Execution Path ----
      const pEff = resolveProducer();
      const digest = computeDigest(pEff);

      const row = liveRow!;
      if (!['staging', 'sealing', 'sealed'].includes(row.state)) {
        throw new StorageInvalidCommandError(`cannot rebase a ${row.state} generation`);
      }
      const current = this.#readView(scopeKey, row.view_name);
      if (current.generation === row.base_generation && current.version === Number(row.base_pointer_version)) {
        throw new StorageInvalidCommandError('generation base is current');
      }

      const maxSteps = options.maxLineageSteps ?? MAX_REBASE_LINEAGE_STEPS;
      let examinedRows = 0;
      let examinedBytes = 0;
      let comparisonBytes = 0;

      const checkTime = (): void => {
        if (Date.now() - startMs > effectiveLimits.maxTransactionDurationMs) {
          throw new StorageCapacityExceededError('rebase exceeded maxTransactionDurationMs');
        }
      };

      // Walk indexed delta manifests in cm_gen_deltas over (handle.base, current] (Rule 5.1 & 5.2)
      const deltaRec = new Map<string, string | null>();
      const deltaMem = new Map<string, boolean>();
      const deltaProj = new Set<string>();
      const deltaRel = new Map<string, StoredRelationship>();
      let hops = 0;
      let cursor = current.generation;
      let expectedVersion = current.version;
      const selectDelta = this.engine.db.prepare('SELECT * FROM cm_gen_deltas WHERE scope_key = ? AND generation = ?');

      while (cursor !== row.base_generation) {
        checkTime();
        if (hops >= maxSteps) {
          throw new StorageInvalidCommandError('rebase lineage exceeds maxLineageSteps');
        }
        const deltaRow = cursor !== null ? (selectDelta.get(scopeKey, cursor) as DeltaDbRow | undefined) : undefined;
        if (!deltaRow || deltaRow.view_name !== row.view_name || Number(deltaRow.pointer_version) !== expectedVersion) {
          throw new StorageInvalidCommandError('rebase lineage is not retained');
        }
        const dRec = JSON.parse(deltaRow.records_json) as Record<string, string | null>;
        const dMem = JSON.parse(deltaRow.memberships_json) as Record<string, boolean>;
        const dProj = JSON.parse(deltaRow.projections_json) as string[];
        const dRel = JSON.parse(deltaRow.relationships_json) as Record<string, StoredRelationship>;

        const rowCount = Object.keys(dRec).length + Object.keys(dMem).length + dProj.length + Object.keys(dRel).length;
        examinedRows += Math.max(1, rowCount);
        examinedBytes +=
          Buffer.byteLength(deltaRow.records_json, 'utf8') +
          Buffer.byteLength(deltaRow.memberships_json, 'utf8') +
          Buffer.byteLength(deltaRow.projections_json, 'utf8') +
          Buffer.byteLength(deltaRow.relationships_json, 'utf8');
        if (examinedRows > effectiveLimits.maxExaminedRows) {
          throw new StorageCapacityExceededError('rebase exceeded maxExaminedRows');
        }
        if (examinedBytes > effectiveLimits.maxExaminedBytes) {
          throw new StorageCapacityExceededError('rebase exceeded maxExaminedBytes');
        }

        for (const [k, v] of Object.entries(dRec)) {
          if (!deltaRec.has(k)) deltaRec.set(k, v);
        }
        for (const [k, v] of Object.entries(dMem)) {
          if (!deltaMem.has(k)) deltaMem.set(k, v);
        }
        for (const k of dProj) deltaProj.add(k);
        for (const [k, rel] of Object.entries(dRel)) {
          if (!deltaRel.has(k)) deltaRel.set(k, rel);
        }
        expectedVersion = Number(deltaRow.base_pointer_version);
        cursor = deltaRow.base_generation;
        hops += 1;
      }
      if (expectedVersion !== Number(row.base_pointer_version)) {
        throw new StorageInvalidCommandError('rebase lineage is not retained');
      }

      // Rule 3.2: guarded heads
      for (const gKey of options.guardedRecords ?? []) {
        if (deltaRec.has(gKey)) {
          throw new StorageCasConflictError(`guarded record changed: ${gKey}`);
        }
      }

      const rowRecords = JSON.parse(row.records_json) as Record<string, string | null>;
      const rowCanonicalRefs = JSON.parse(row.canonical_refs_json) as string[];
      const rowProjections = JSON.parse(row.projections_json) as Record<string, string | null>;
      const rowMemberships = JSON.parse(row.memberships_json) as Record<string, boolean>;
      const rowRelationships = JSON.parse(row.relationships_json) as Record<string, StoredRelationship>;
      const rowStamps = JSON.parse(row.stamps_json) as Record<string, DecimalCounter>;

      // Rule 3.7: immutable-canonical dedup (only with descriptor)
      const payloadRedundant = new Set<string>();
      const targetBaseRow = current.generation !== null ? this.#readGenRow(scopeKey, current.generation) : undefined;
      const targetBaseContent: Record<string, string> | undefined =
        targetBaseRow?.content_json !== null && targetBaseRow?.content_json !== undefined
          ? (JSON.parse(targetBaseRow.content_json) as Record<string, string>)
          : undefined;

      if (descriptor) {
        for (const [k, val] of Object.entries(rowRecords)) {
          if (matchRecordRule(descriptor, k)?.mutability === 'immutable-canonical') {
            const existing = deltaRec.has(k) ? deltaRec.get(k) : this.#findCanonicalRecord(scopeKey, k);
            if (existing !== undefined) {
              comparisonBytes += Buffer.byteLength(val ?? '', 'utf8') + Buffer.byteLength(existing ?? '', 'utf8');
              if (comparisonBytes > effectiveLimits.maxComparisonBytes) {
                throw new StorageCapacityExceededError('rebase exceeded maxComparisonBytes');
              }
              if (val !== existing) {
                throw new StorageIdempotencyConflictError(`immutable-canonical byte conflict: ${k}`);
              }
              const physicallyDurableForView =
                deltaRec.has(k) ||
                this.#hasCommittedCanonical(scopeKey, k) ||
                this.#hasOwnPrivateCanonical(scopeKey, row.view_ref, k);
              if (physicallyDurableForView) {
                payloadRedundant.add(k);
              }
            }
          }
        }
        for (const k of rowCanonicalRefs) {
          if (matchRecordRule(descriptor, k)?.mutability === 'immutable-canonical' && deltaRec.has(k)) {
            const existing = deltaRec.get(k);
            const ownVal = this.#findCanonicalRecord(scopeKey, k);
            if (ownVal !== undefined && existing !== ownVal) {
              throw new StorageIdempotencyConflictError(`immutable-canonical byte conflict: ${k}`);
            }
            payloadRedundant.add(k);
          }
        }
      }

      // Rule 4.2 (stage ii): membership reconciliation
      const alreadyPublishedMem = new Set<string>();
      for (const [k, val] of Object.entries(rowMemberships)) {
        if (deltaMem.has(k) && deltaMem.get(k) === val) {
          alreadyPublishedMem.add(k);
        }
      }

      // Rule 4.1 & 4.2 (stage iii): typed dependency graph & closure eviction
      const adj = new Map<string, Set<string>>();
      let edgeCount = 0;
      const nodeId = (kind: GenerationDependencyTarget['kind'], key: string): string => `${kind}:${key}`;
      const link = (a: string, b: string): void => {
        if (a === b) return;
        let sa = adj.get(a);
        if (!sa) adj.set(a, (sa = new Set()));
        if (!sa.has(b)) {
          edgeCount += 1;
          if (edgeCount > effectiveLimits.maxDependencyEdges) {
            throw new StorageCapacityExceededError('rebase exceeded maxDependencyEdges');
          }
          sa.add(b);
          let sb = adj.get(b);
          if (!sb) adj.set(b, (sb = new Set()));
          sb.add(a);
        }
      };

      for (const group of options.coupledGroups ?? []) {
        for (let i = 1; i < group.length; i++) {
          link(nodeId(group[0]!.kind, group[0]!.key), nodeId(group[i]!.kind, group[i]!.key));
        }
      }

      if (descriptor) {
        const allMemKeys = new Set([...Object.keys(rowMemberships), ...deltaMem.keys()]);
        const allProjKeys = new Set([...Object.keys(rowProjections), ...deltaProj]);
        const allRecKeys = new Set([
          ...Object.keys(rowRecords),
          ...rowCanonicalRefs,
          ...deltaRec.keys(),
          ...Object.values(rowRelationships).flatMap((r) => [r.from, r.to]),
          ...[...deltaRel.values()].flatMap((r) => [r.from, r.to]),
        ]);
        for (const recRule of descriptor.recordRules) {
          for (const rKey of allRecKeys) {
            if (!rKey.startsWith(recRule.prefix)) continue;
            const suffix = rKey.slice(recRule.prefix.length);
            for (const depMem of recRule.dependentMemberships ?? []) {
              const c1 = `${depMem}${suffix}`;
              const c2 = `${depMem}${rKey}`;
              if (allMemKeys.has(c1)) link(nodeId('record', rKey), nodeId('membership', c1));
              if (allMemKeys.has(c2)) link(nodeId('record', rKey), nodeId('membership', c2));
            }
            for (const depProj of recRule.dependentProjections ?? []) {
              const c1 = `${depProj}${suffix}`;
              const c2 = `${depProj}${rKey}`;
              if (allProjKeys.has(c1)) link(nodeId('record', rKey), nodeId('projection', c1));
              if (allProjKeys.has(c2)) link(nodeId('record', rKey), nodeId('projection', c2));
            }
          }
        }
      }

      for (const rel of Object.values(rowRelationships)) {
        link(nodeId('record', rel.from), nodeId('record', rel.to));
        link(nodeId('record', rel.from), nodeId('membership', rel.from));
        link(nodeId('record', rel.to), nodeId('membership', rel.to));
      }

      const conflictSeeds = new Set<string>();
      for (const k of deltaRec.keys()) {
        if (!payloadRedundant.has(k)) conflictSeeds.add(nodeId('record', k));
      }
      for (const k of deltaMem.keys()) {
        if (!alreadyPublishedMem.has(k)) conflictSeeds.add(nodeId('membership', k));
      }
      for (const k of deltaProj) conflictSeeds.add(nodeId('projection', k));
      for (const rel of deltaRel.values()) {
        conflictSeeds.add(nodeId('record', rel.from));
        conflictSeeds.add(nodeId('record', rel.to));
        conflictSeeds.add(nodeId('membership', rel.from));
        conflictSeeds.add(nodeId('membership', rel.to));
      }

      const evictedNodes = new Set<string>();
      const queue = [...conflictSeeds];
      while (queue.length > 0) {
        const cur = queue.pop()!;
        if (evictedNodes.has(cur)) continue;
        evictedNodes.add(cur);
        for (const next of adj.get(cur) ?? []) {
          if (!evictedNodes.has(next)) queue.push(next);
        }
      }

      const nextRecords: Record<string, string | null> = {};
      const nextCanonicalRefs: string[] = [];
      const nextProjections: Record<string, string | null> = {};
      const nextMemberships: Record<string, boolean> = {};
      const nextRelationships: Record<string, StoredRelationship> = {};
      const nextStamps: Record<string, DecimalCounter> = {};
      const droppedRecords: string[] = [];
      const droppedMemberships: string[] = [];
      const droppedProjections: string[] = [];

      for (const [k, v] of Object.entries(rowRecords)) {
        if (evictedNodes.has(nodeId('record', k))) {
          droppedRecords.push(k);
        } else if (payloadRedundant.has(k)) {
          if (!targetBaseContent || !Object.hasOwn(targetBaseContent, k)) {
            nextCanonicalRefs.push(k);
          }
        } else {
          nextRecords[k] = v;
          const st = own(rowStamps, `r:${k}`);
          if (st !== undefined) nextStamps[`r:${k}`] = st;
        }
      }
      for (const k of rowCanonicalRefs) {
        if (evictedNodes.has(nodeId('record', k))) {
          if (!droppedRecords.includes(k)) droppedRecords.push(k);
        } else if (!Object.hasOwn(nextRecords, k) && !nextCanonicalRefs.includes(k)) {
          if (!targetBaseContent || !Object.hasOwn(targetBaseContent, k)) {
            nextCanonicalRefs.push(k);
          }
        }
      }
      for (const [k, v] of Object.entries(rowMemberships)) {
        if (alreadyPublishedMem.has(k)) continue;
        if (evictedNodes.has(nodeId('membership', k))) {
          droppedMemberships.push(k);
        } else {
          nextMemberships[k] = v;
          const st = own(rowStamps, `m:${k}`);
          if (st !== undefined) nextStamps[`m:${k}`] = st;
        }
      }
      for (const [k, v] of Object.entries(rowProjections)) {
        if (evictedNodes.has(nodeId('projection', k))) {
          droppedProjections.push(k);
        } else {
          nextProjections[k] = v;
          const st = own(rowStamps, `p:${k}`);
          if (st !== undefined) nextStamps[`p:${k}`] = st;
        }
      }
      for (const [k, rel] of Object.entries(rowRelationships)) {
        if (
          deltaRel.has(k) ||
          evictedNodes.has(nodeId('record', rel.from)) ||
          evictedNodes.has(nodeId('record', rel.to)) ||
          evictedNodes.has(nodeId('membership', rel.from)) ||
          evictedNodes.has(nodeId('membership', rel.to))
        ) {
          continue;
        }
        nextRelationships[k] = rel;
        const st = own(rowStamps, `l:${k}`);
        if (st !== undefined) nextStamps[`l:${k}`] = st;
      }

      nextCanonicalRefs.sort(cmpUtf8);
      droppedRecords.sort(cmpUtf8);
      droppedMemberships.sort(cmpUtf8);
      droppedProjections.sort(cmpUtf8);

      const outputBytes = Buffer.byteLength(
        JSON.stringify({
          nextRecords,
          nextCanonicalRefs,
          nextProjections,
          nextMemberships,
          nextRelationships,
          nextStamps,
          droppedRecords,
          droppedMemberships,
          droppedProjections,
        }),
        'utf8',
      );
      if (outputBytes > effectiveLimits.maxOutputBytes) {
        throw new StorageCapacityExceededError('rebase exceeded maxOutputBytes');
      }
      checkTime();

      const nextId = issue('gen');
      const nextBase: GenerationBase = { generation: current.generation, pointerVersion: current.version };
      const privacy: 'committed' | 'private' = this.#isPrivateViewRef(scopeKey, e1.viewRef) ? 'private' : 'committed';

      this.engine.db
        .prepare("UPDATE cm_gen_generations SET state = 'aborted' WHERE scope_key = ? AND generation = ?")
        .run(scopeKey, handle.generation);
      this.engine.db
        .prepare("UPDATE cm_gen_e1 SET state = 'aborted', retirement_json = ? WHERE scope_key = ? AND generation = ?")
        .run(JSON.stringify({ kind: 'rebased', successor: nextId }), scopeKey, handle.generation);

      this.engine.db
        .prepare(
          `INSERT INTO cm_gen_generations(
             scope_key, generation, view_name, view_ref, state,
             base_generation, base_pointer_version,
             records_json, canonical_refs_json, projections_json, memberships_json, relationships_json, stamps_json,
             sealed, corrupted
           ) VALUES(?, ?, ?, ?, 'staging', ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
        )
        .run(
          scopeKey,
          nextId,
          row.view_name,
          row.view_ref,
          nextBase.generation,
          nextBase.pointerVersion,
          JSON.stringify(nextRecords),
          JSON.stringify(nextCanonicalRefs),
          JSON.stringify(nextProjections),
          JSON.stringify(nextMemberships),
          JSON.stringify(nextRelationships),
          JSON.stringify(nextStamps),
        );

      this.engine.db
        .prepare(
          `INSERT INTO cm_gen_e1(
             scope_key, generation, view_ref, lineage, base_generation, base_pointer_version,
             state, retention, retirement_json
           ) VALUES(?, ?, ?, ?, ?, ?, 'staging', 'retained', NULL)`,
        )
        .run(scopeKey, nextId, e1.viewRef, e1.lineage, nextBase.generation, nextBase.pointerVersion);

      this.engine.db
        .prepare('UPDATE cm_gen_e1l SET tip = ?, steps = steps + 1 WHERE scope_key = ? AND lineage = ?')
        .run(nextId, scopeKey, e1.lineage);

      const privKeyForEvidence = privacy === 'private' ? this.#ensurePrivateKey(scopeKey, e1.viewRef) : null;
      this.engine.db
        .prepare(
          `INSERT INTO cm_gen_e2(scope_key, predecessor, view_ref, privacy, semantic_options_digest, effective_producer, sealed_producer)
           VALUES(?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          scopeKey,
          handle.generation,
          e1.viewRef,
          privacy,
          digest,
          privKeyForEvidence ? null : pEff,
          privKeyForEvidence && pEff !== null ? sealPrivateValue(privKeyForEvidence, pEff) : null,
        );

      const sealedReport = privKeyForEvidence
        ? sealPrivateValue(
            privKeyForEvidence,
            JSON.stringify({ advancedSteps: hops, droppedRecords, droppedMemberships, droppedProjections }),
          )
        : null;
      this.engine.db
        .prepare(
          `INSERT INTO cm_gen_e3(
             scope_key, predecessor, view_ref, privacy, report_available, advanced_steps,
             dropped_records_json, dropped_memberships_json, dropped_projections_json, sealed_report
           ) VALUES(?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
        )
        .run(
          scopeKey,
          handle.generation,
          e1.viewRef,
          privacy,
          privKeyForEvidence ? 0 : hops,
          privKeyForEvidence ? '[]' : JSON.stringify(droppedRecords),
          privKeyForEvidence ? '[]' : JSON.stringify(droppedMemberships),
          privKeyForEvidence ? '[]' : JSON.stringify(droppedProjections),
          sealedReport,
        );

      const result: RebasedGenerationHandle = {
        outcome: 'rebased',
        view: row.view_name,
        generation: nextId,
        base: Object.freeze({ ...nextBase }),
        state: 'staging',
        retirement: null,
        rebasedFrom: handle.generation,
        advancedSteps: hops,
        droppedRecords: Object.freeze([...droppedRecords]),
        droppedMemberships: Object.freeze([...droppedMemberships]),
        droppedProjections: Object.freeze([...droppedProjections]),
      };
      return Object.freeze(result);
    });
  }

  readGenerationState(ctx: QualifiedAuthorityReadContext, view: string, generation: string): Promise<GenerationState | null> {
    const validView = checkName(view, 'view');
    const validGen = checkName(generation, 'generation');
    return this.#read(ctx, [validView], (scopeKey) => {
      const row = this.engine.db
        .prepare('SELECT view_name AS viewName, state FROM cm_gen_generations WHERE scope_key = ? AND generation = ?')
        .get(scopeKey, validGen) as { viewName: string; state: GenerationState } | undefined;
      return row?.viewName === validView ? row.state : null;
    });
  }

  readViewPointer(
    ctx: QualifiedAuthorityReadContext,
    view: string,
  ): Promise<{ readonly generation: string | null; readonly version: number; readonly metadata: string | null }> {
    const validView = checkName(view, 'view');
    return this.#read(ctx, [validView], (scopeKey) => {
      const v = this.#readView(scopeKey, validView);
      return { generation: v.generation, version: v.version, metadata: v.metadata };
    });
  }

  readCurrentRecord(ctx: QualifiedAuthorityReadContext, view: string, key: string): Promise<string | null> {
    const validView = checkName(view, 'view');
    return this.#read(ctx, [validView], (scopeKey) => {
      const v = this.#readView(scopeKey, validView);
      if (v.generation === null) return null;
      const row = this.engine.db
        .prepare('SELECT content_json AS contentJson, corrupted FROM cm_gen_generations WHERE scope_key = ? AND generation = ?')
        .get(scopeKey, v.generation) as { contentJson: string | null; corrupted: number } | undefined;
      if (!row || Number(row.corrupted) === 1 || row.contentJson === null) return null;
      const content = JSON.parse(row.contentJson) as Record<string, string>;
      return own(content, key) ?? null;
    });
  }

  readCurrentProjection(ctx: QualifiedAuthorityReadContext, view: string, key: string): Promise<string | null> {
    const validView = checkName(view, 'view');
    return this.#read(ctx, [validView], (scopeKey) => {
      const v = this.#readView(scopeKey, validView);
      if (v.generation === null) return null;
      const row = this.engine.db
        .prepare('SELECT content_projections_json AS contentJson, corrupted FROM cm_gen_generations WHERE scope_key = ? AND generation = ?')
        .get(scopeKey, v.generation) as { contentJson: string | null; corrupted: number } | undefined;
      if (!row || Number(row.corrupted) === 1 || row.contentJson === null) return null;
      const content = JSON.parse(row.contentJson) as Record<string, string>;
      return own(content, key) ?? null;
    });
  }

  readGenerationReceipt(ctx: QualifiedAuthorityReadContext, view: string, generation: string): Promise<GenerationReceipt | null> {
    const validView = checkName(view, 'view');
    const validGen = checkName(generation, 'generation');
    return this.#read(ctx, [validView], (scopeKey) => {
      const row = this.engine.db
        .prepare(
          `SELECT receipt, view_name AS view, generation, pointer_version AS pointerVersion
           FROM cm_gen_receipts
           WHERE scope_key = ? AND view_name = ? AND generation = ?`,
        )
        .get(scopeKey, validView, validGen) as GenerationReceipt | undefined;
      return row ? Object.freeze({ ...row, pointerVersion: Number(row.pointerVersion) }) : null;
    });
  }

  readGenerationJournal(
    ctx: QualifiedAuthorityReadContext,
    view: string,
  ): Promise<readonly { readonly generation: string; readonly pointerVersion: number; readonly receipt: string }[]> {
    const validView = checkName(view, 'view');
    return this.#read(ctx, [validView], (scopeKey) => {
      const rows = this.engine.db
        .prepare(
          `SELECT generation, pointer_version AS pointerVersion, receipt
           FROM cm_gen_journal
           WHERE scope_key = ? AND view_name = ?
           ORDER BY pointer_version ASC`,
        )
        .all(scopeKey, validView) as unknown as readonly { generation: string; pointerVersion: number; receipt: string }[];
      return Object.freeze(rows.map((r) => Object.freeze({ generation: r.generation, pointerVersion: Number(r.pointerVersion), receipt: r.receipt })));
    });
  }

  reclaimGenerations(ctx: QualifiedAuthorityCommitContext, view: string): Promise<readonly string[]> {
    const validView = checkName(view, 'view');
    return this.#commit(ctx, [validView], 'hot', (scopeKey) => {
      const kernelNowMs = Date.parse(ctx.kernelClock());
      const backendNowMs = Date.parse(this.backendClockFn ? this.backendClockFn() : ctx.kernelClock());
      const retained = this.pinStore.livePinnedGenerations(scopeKey, kernelNowMs, backendNowMs);
      const candidates = this.engine.db
        .prepare(
          `SELECT generation FROM cm_gen_generations
           WHERE scope_key = ? AND view_name = ? AND state IN ('superseded', 'aborted')`,
        )
        .all(scopeKey, validView) as unknown as readonly { generation: string }[];
      const disposed = candidates
        .map((c) => c.generation)
        .filter((id) => !retained.has(id))
        .sort();
      const delGen = this.engine.db.prepare('DELETE FROM cm_gen_generations WHERE scope_key = ? AND generation = ?');
      const delDelta = this.engine.db.prepare('DELETE FROM cm_gen_deltas WHERE scope_key = ? AND generation = ?');
      const updE1 = this.engine.db.prepare("UPDATE cm_gen_e1 SET retention = 'reclaimed' WHERE scope_key = ? AND generation = ?");
      for (const id of disposed) {
        delGen.run(scopeKey, id);
        delDelta.run(scopeKey, id);
        updE1.run(scopeKey, id);
      }
      return Object.freeze(disposed);
    });
  }

  disposeGenerationsMandatory(ctx: QualifiedAuthorityCommitContext, view: string): Promise<readonly string[]> {
    const validView = checkName(view, 'view');
    return this.#commit(ctx, [validView], 'hot', (scopeKey) => {
      const candidates = this.engine.db
        .prepare(
          `SELECT generation FROM cm_gen_generations
           WHERE scope_key = ? AND view_name = ? AND state IN ('superseded', 'aborted')`,
        )
        .all(scopeKey, validView) as unknown as readonly { generation: string }[];
      const disposed = candidates.map((c) => c.generation).sort();
      const delGen = this.engine.db.prepare('DELETE FROM cm_gen_generations WHERE scope_key = ? AND generation = ?');
      const delDelta = this.engine.db.prepare('DELETE FROM cm_gen_deltas WHERE scope_key = ? AND generation = ?');
      const updE1 = this.engine.db.prepare("UPDATE cm_gen_e1 SET retention = 'disposed' WHERE scope_key = ? AND generation = ?");
      for (const id of disposed) {
        delGen.run(scopeKey, id);
        delDelta.run(scopeKey, id);
        updE1.run(scopeKey, id);
      }
      return Object.freeze(disposed);
    });
  }

  purgeViewGenerations(ctx: QualifiedAuthorityCommitContext, view: string, privacy: 'committed' | 'private'): Promise<readonly string[]> {
    const validView = checkName(view, 'view');
    return this.#commit(ctx, [validView], 'hot', (scopeKey) => {
      const reg = this.#lookupViewRegistry(scopeKey, validView);
      const viewRef = reg?.viewRef;
      const rows = this.engine.db
        .prepare('SELECT generation, state FROM cm_gen_generations WHERE scope_key = ? AND view_name = ?')
        .all(scopeKey, validView) as unknown as readonly { generation: string; state: GenerationState }[];
      const purgedIds: string[] = [];

      const updInFlightE1 = this.engine.db.prepare(
        "UPDATE cm_gen_e1 SET state = 'aborted', retirement_json = ?, retention = 'disposed' WHERE scope_key = ? AND generation = ?",
      );
      const updDisposedE1 = this.engine.db.prepare(
        "UPDATE cm_gen_e1 SET retention = 'disposed' WHERE scope_key = ? AND generation = ?",
      );
      for (const row of rows) {
        purgedIds.push(row.generation);
        if (row.state === 'staging' || row.state === 'sealing' || row.state === 'sealed') {
          updInFlightE1.run(JSON.stringify({ kind: 'purged' }), scopeKey, row.generation);
        } else {
          updDisposedE1.run(scopeKey, row.generation);
        }
      }
      this.engine.db.prepare('DELETE FROM cm_gen_generations WHERE scope_key = ? AND view_name = ?').run(scopeKey, validView);
      this.engine.db.prepare('DELETE FROM cm_gen_deltas WHERE scope_key = ? AND view_name = ?').run(scopeKey, validView);

      if (viewRef) {
        this.engine.db
          .prepare("UPDATE cm_gen_e1 SET retention = 'disposed' WHERE scope_key = ? AND view_ref = ?")
          .run(scopeKey, viewRef);
        this.engine.db
          .prepare('UPDATE cm_gen_e1l SET purged = ? WHERE scope_key = ? AND view_ref = ?')
          .run(privacy, scopeKey, viewRef);
        this.engine.db
          .prepare("UPDATE cm_gen_e1l SET binding = 'released' WHERE scope_key = ? AND view_ref = ? AND binding = 'active'")
          .run(scopeKey, viewRef);
        if (privacy === 'private') {
          this.engine.db
            .prepare("UPDATE cm_gen_e1l SET binding = 'released' WHERE scope_key = ? AND view_ref = ? AND binding = 'consumed'")
            .run(scopeKey, viewRef);
          this.engine.db.prepare('DELETE FROM cm_gen_producers WHERE scope_key = ? AND view_ref = ?').run(scopeKey, viewRef);
          this.engine.db
            .prepare('DELETE FROM cm_gen_private_canonical_records WHERE scope_key = ? AND view_ref = ?')
            .run(scopeKey, viewRef);
          this.engine.db.prepare('DELETE FROM cm_gen_e2 WHERE scope_key = ? AND view_ref = ?').run(scopeKey, viewRef);
          this.engine.db.prepare('DELETE FROM cm_gen_e3 WHERE scope_key = ? AND view_ref = ?').run(scopeKey, viewRef);
          this.engine.db.prepare('DELETE FROM cm_gen_private_keys WHERE scope_key = ? AND view_ref = ?').run(scopeKey, viewRef);
          this.pinStore.purgePrivateTokensForViewRef(scopeKey, viewRef);
        }
      }

      this.engine.db.prepare('DELETE FROM cm_gen_view_registry WHERE scope_key = ? AND view_name = ?').run(scopeKey, validView);
      if (privacy === 'private') {
        this.engine.db.prepare('DELETE FROM cm_gen_views WHERE scope_key = ? AND view_name = ?').run(scopeKey, validView);
        this.engine.db.prepare('DELETE FROM cm_gen_receipts WHERE scope_key = ? AND view_name = ?').run(scopeKey, validView);
        this.engine.db.prepare('DELETE FROM cm_gen_journal WHERE scope_key = ? AND view_name = ?').run(scopeKey, validView);

        // Verified destruction check: confirm disposable key, private evidence, and metadata are gone before commit.
        const countWhere = (sql: string, param: string): number =>
          Number((this.engine.db.prepare(sql).get(scopeKey, param) as { c: number }).c);
        const remainingViewRows = countWhere('SELECT COUNT(*) AS c FROM cm_gen_views WHERE scope_key = ? AND view_name = ?', validView) +
          countWhere('SELECT COUNT(*) AS c FROM cm_gen_view_registry WHERE scope_key = ? AND view_name = ?', validView);
        const remainingPrivateRows = viewRef
          ? countWhere('SELECT COUNT(*) AS c FROM cm_gen_private_keys WHERE scope_key = ? AND view_ref = ?', viewRef) +
            countWhere('SELECT COUNT(*) AS c FROM cm_gen_e2 WHERE scope_key = ? AND view_ref = ?', viewRef) +
            countWhere('SELECT COUNT(*) AS c FROM cm_gen_e3 WHERE scope_key = ? AND view_ref = ?', viewRef) +
            countWhere('SELECT COUNT(*) AS c FROM cm_gen_producers WHERE scope_key = ? AND view_ref = ?', viewRef) +
            countWhere(
              'SELECT COUNT(*) AS c FROM cm_gen_private_canonical_records WHERE scope_key = ? AND view_ref = ?',
              viewRef,
            )
          : 0;
        if (remainingViewRows > 0 || remainingPrivateRows > 0) {
          throw new StorageUnavailableError('verified private key and metadata destruction failed');
        }
      } else {
        this.engine.db
          .prepare('UPDATE cm_gen_views SET generation = NULL, metadata = NULL, metadata_sealed = 0 WHERE scope_key = ? AND view_name = ?')
          .run(scopeKey, validView);
      }

      purgedIds.sort();
      return Object.freeze(purgedIds);
    });
  }

  lifecycleEvidence(
    ctx: QualifiedAuthorityCommitContext,
    generation: string,
  ): Promise<{ readonly e1: GenerationLifecycleEvidence; readonly lineage: GenerationLineageEvidence } | null> {
    const validGen = checkName(generation, 'generation');
    return this.#commit(ctx, [], 'hot', (scopeKey) => {
      const e1 = this.#readE1(scopeKey, validGen);
      if (!e1) return null;
      const lineage = this.#readE1l(scopeKey, e1.lineage);
      if (!lineage) return null;
      return Object.freeze({ e1: Object.freeze({ ...e1 }), lineage: Object.freeze({ ...lineage }) });
    });
  }
}

import { createHash } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import pg from 'pg';
import { readLastStop, type LastStop } from '../broker/protocol.ts';

/**
 * MONDAY.md r3 §4.3.8 — independent durable latches plus a monotonic
 * `state_generation`.
 *
 * r2 stored one `state` enum with no transition rule, so a recovery racing a
 * kill could overwrite it. r3 keeps one latch per ceremony:
 *
 * - restrictive transitions (`kill`, `quarantine`, `revoke key`,
 *   `mark recovery-required`) are unconditional, commutative and idempotent;
 *   they are applied in memory first (0 ms) and never refused;
 * - permissive transitions (`reactivate`, `unquarantine`) are a compare-and-swap on `state_generation`, clear
 *   exactly one latch, and refuse when a restrictive transition is still
 *   unpersisted.
 *
 * No operation in this module ever removes an entry from
 * `revoked_node_fingerprints`.
 */

export type ControlLatch = 'killed' | 'quarantined' | 'recovery_required';

export type ControlMode = 'active' | ControlLatch;

/** The effective control mode blocks every non-emergency operation. */
export type RecoveryOp = 'reactivate' | 'unquarantine';

export type ControlPermitRefusal =
  | 'public-key-revoked'
  | 'key-rotation-required'
  | 'invalid-state'
  | 'refused-state-changed'
  | 'recovery-unavailable'
  | 'store-unavailable';

export interface ControlStateSnapshot {
  readonly lastStop?: LastStop;
  readonly mode: ControlMode;
  /** Monotonic, incremented by every transition. */
  readonly stateGeneration: number;
  readonly killed: boolean;
  readonly quarantined: boolean;
  readonly recoveryRequired: boolean;
  /** Two authenticated links overlapped. Not a proof of key compromise (§4.3.6). */
  readonly overlapObserved: boolean;
  readonly revokedNodeFingerprints: readonly string[];
  /** `true` when every restrictive transition issued so far is persisted. */
  readonly persisted: boolean;
  /** The first clock latch is itself being written. No other restriction is pending. */
  readonly installingRecovery?: boolean;
  readonly updatedAtMs: number;
  /** r4 §4.3.8/§4.3.9: the durable fencing watermark of the last merged row. */
  readonly fencedThroughGeneration: number;
  /** r4: the currently claimed broker generation of the last merged row. */
  readonly brokerGeneration: number;
  /** r4: the boot identity of the last merged row. */
  readonly bootId: string | null;
  /** r4: `run_state` of the last merged row. */
  readonly runState: string | null;
}

/** The caller identity a permissive CAS is armed with (r4 §4.3.8). */
export interface ControlCaller {
  readonly brokerGeneration: number;
  readonly bootId: string;
}

export type Permitted =
  | { readonly ok: true; readonly stateGeneration: number }
  | { readonly ok: false; readonly reason: ControlPermitRefusal };

export interface RestrictOptions {
  readonly reason?: string;
  /** Adds a fingerprint to `revoked_node_fingerprints`; never removes one. */
  readonly revokeKeyFingerprint?: string;
  readonly revokeAdditionalKeys?: readonly string[];
  /** Records that two authenticated links overlapped (`overlap_observed`). */
  readonly overlapObserved?: boolean;
}

export interface RestrictResult {
  /** Always `true`: local fencing is 0 ms and unconditional. */
  readonly fenced: true;
  /** `true` only when the transition reached PostgreSQL. */
  readonly persisted: boolean;
  readonly stateGeneration: number;
}

export interface ControlStateStore {
  /** Local restrictions have already fenced grants. Reloads can discover others. */
  observeChanges?(listener: (source: 'local' | DurableControlRow) => void): void;
  /** Synchronous 0 ms read of the effective state (local latch OR durable latch). */
  snapshot(): ControlStateSnapshot;
  /** `active` only when no latch is set and the store is confirmed healthy. */
  isOperational(): boolean;
  isKeyRevoked(fingerprint: string): boolean;
  /**
   * Reads the durable row. `false` means PostgreSQL was unreachable, in which
   * case the store contributes nothing and callers fail closed.
   */
  load(): Promise<boolean>;
  /** Probes `to_regclass('remote.v1_control_state') is not null`. */
  schemaCompatible(): Promise<boolean>;
  isReady(): boolean | Promise<boolean>;
  /**
   * Restrictive transition: unconditional, applied in memory first, then
   * persisted (retried in the background while PostgreSQL is down).
   */
  restrict(latch: ControlLatch, options?: RestrictOptions): Promise<RestrictResult>;
  /**
   * Permissive transition: compare-and-swap on `state_generation`, clears
   * exactly one latch, refused while a restrictive transition is unpersisted.
   * r4: the CAS is also generation-conditional — expected state generation,
   * current broker generation, boot identity, `run_state = 'running'`, the
   * fencing watermark covering the own generation, the targeted latch set and
   * pinned-key eligibility are all SQL predicates.
   */
  permit(
    op: RecoveryOp,
    expectedStateGeneration: number,
    currentKeyFingerprint: string,
    caller?: ControlCaller,
  ): Promise<Permitted>;
  /**
   * Reads the durable row again, so a latch set by another broker takes effect
   * here. Never downgrades a latch that is still unpersisted locally.
   */
  refresh(): Promise<boolean>;
  /**
   * r4 §4.3.9: merges a full durable row that was already fetched (generation
   * claim or heartbeat `RETURNING *`) into memory, without persisting and
   * without an extra query. Latches are the union of the durable flags and the
   * local ones, so an unpersisted local latch is never downgraded.
   */
  mergeRow?(row: DurableControlRow): void;
  /** `true` while a restrictive transition has not reached PostgreSQL. */
  pendingRestrictive(): boolean;
  /** `true` once every pending restrictive transition has been persisted. */
  flushPending(): Promise<boolean>;
  close?(): Promise<void>;
}

/** Deterministic SHA-256 hex fingerprint over SPKI DER of the pinned Ed25519 key. */
export function computeKeyFingerprint(publicKey: KeyObject): string {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex');
}

/** The latch a recovery op clears, and the latch it requires to be set. */
export const permitTarget: Readonly<Record<RecoveryOp, ControlLatch>> = Object.freeze({
  reactivate: 'killed',
  unquarantine: 'quarantined',
});

export const controlStateSchemaCheckSql =
  "select to_regclass('remote.v1_control_state') is not null as exists";

const latches = ['killed', 'quarantined', 'recovery_required'] as const;

export const controlStateSelectSql =
  'select killed, quarantined, recovery_required, overlap_observed, ' +
  'revoked_node_fingerprints, state_generation, broker_generation, fenced_through_generation, ' +
  'boot_id, run_state, last_stop, ' +
  'extract(epoch from heartbeat_at) * 1000 as heartbeat_at_ms, ' +
  'extract(epoch from updated_at) * 1000 as updated_at_ms ' +
  'from remote.v1_control_state where singleton_id = true';

/**
 * Restrictive transition. No condition on any generation, so it is commutative
 * and idempotent, and an array union so a fingerprint is only ever added.
 * BLOCKER-4: the statement returns the durable generation and the store
 * adopts it on commit — the generation is never invented locally.
 */
export const controlStateRestrictSql =
  'update remote.v1_control_state set ' +
  'killed = killed or $1, ' +
  'quarantined = quarantined or $2, ' +
  'recovery_required = recovery_required or $3, ' +
  'overlap_observed = overlap_observed or $4, ' +
  "revoked_node_fingerprints = (select coalesce(array_agg(distinct fp order by fp), '{}'::text[]) " +
  'from unnest(remote.v1_control_state.revoked_node_fingerprints || $5::text[]) as fp), ' +
  'state_generation = state_generation + 1, ' +
  'last_stop = coalesce($7::jsonb, last_stop), ' +
  'updated_at = $6::timestamptz ' +
  'where singleton_id = true ' +
  'returning state_generation';

/**
 * r4 §4.3.8 permissive transition. The SQL predicate is necessary but not
 * sufficient (local completion validation is also mandatory):
 *
 * ```sql
 * update remote.v1_control_state
 * set <latch> = false, state_generation = state_generation + 1, updated_at = $5
 * where singleton_id = true
 *   and state_generation = $1          -- CAS on the captured generation
 *   and broker_generation = $2         -- the current claimed generation
 *   and boot_id = $3                   -- this boot identity
 *   and run_state = 'running'
 *   and fenced_through_generation >= $2 - 1   -- predecessor barrier committed
 *   and <latch> = true                 -- the targeted latch is set
 *   and not (revoked_node_fingerprints @> array[$4::text])  -- pinned-key eligibility
 * returning state_generation;
 * ```
 *
 * Zero rows means `refused-state-changed`; the proof is spent and no local
 * authorization is restored. No operation ever removes a revoked fingerprint.
 */
export function controlStatePermitSql(latch: ControlLatch): string {
  return 'update remote.v1_control_state set ' +
    latch + ' = false, ' +
    'state_generation = state_generation + 1, ' +
    'updated_at = $5::timestamptz ' +
    'where singleton_id = true ' +
    'and state_generation = $1 ' +
    'and broker_generation = $2 ' +
    'and boot_id = $3 ' +
    "and run_state = 'running' " +
    'and fenced_through_generation >= $2 - 1 ' +
    'and ' + latch + ' = true ' +
    'and not (revoked_node_fingerprints @> array[$4::text]) ' +
    'returning state_generation';
}

export type ControlStatePool = Pick<pg.Pool, 'query'> & {
  end?(): Promise<void>;
  on?(event: 'error', listener: (error: Error) => void): unknown;
};

export interface ControlStateRow {
  last_stop?: unknown;
  killed: boolean;
  quarantined: boolean;
  recovery_required: boolean;
  overlap_observed: boolean;
  revoked_node_fingerprints: string[] | null;
  state_generation: number | string;
  broker_generation: number | string;
  fenced_through_generation: number | string;
  boot_id: string | null;
  run_state: 'running' | 'clean';
  heartbeat_at_ms: number | string | null;
  updated_at_ms: number | string | null;
}

/**
 * A durable control row as returned by the generation claim / heartbeat
 * `RETURNING *`: every column optional so partial rows merge too.
 */
export interface DurableControlRow {
  readonly last_stop?: unknown;
  readonly killed?: boolean;
  readonly quarantined?: boolean;
  readonly recovery_required?: boolean;
  readonly overlap_observed?: boolean;
  readonly revoked_node_fingerprints?: readonly string[] | null;
  readonly state_generation?: number | string;
  readonly broker_generation?: number | string;
  readonly fenced_through_generation?: number | string;
  readonly boot_id?: string | null;
  readonly run_state?: 'running' | 'clean';
  readonly updated_at_ms?: number | string | null;
}

const queryTimeoutMs = 5_000;
const retryDelayMs = 250;
const retryMaxMs = 5_000;

function toNumber(value: number | string | null | undefined): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function stopFor(latch: ControlLatch, at: number): LastStop | undefined {
  if (latch === 'quarantined') return;
  return Object.freeze({ reason: latch === 'killed' ? 'owner-kill' : 'recovery', at });
}

function modeOf(killed: boolean, quarantined: boolean, recoveryRequired: boolean): ControlMode {
  if (killed) return 'killed';
  if (quarantined) return 'quarantined';
  if (recoveryRequired) return 'recovery_required';
  return 'active';
}

function latchFlag(latchesSet: Readonly<Record<ControlLatch, boolean>>, latch: ControlLatch): boolean {
  return latchesSet[latch];
}

/**
 * In-memory store used by tests and by the static trunk adapter's default. It
 * implements the same transition rules without PostgreSQL.
 */
export class InMemoryControlStateStore implements ControlStateStore {
  #observer?: (source: 'local' | DurableControlRow) => void;
  observeChanges(listener: (source: 'local' | DurableControlRow) => void) { this.#observer = listener; }
  readonly #latches: Record<ControlLatch, boolean> = {
    killed: false, quarantined: false, recovery_required: false,
  };
  readonly #revoked = new Set<string>();
  #overlapObserved = false;
  #stateGeneration: number;
  #fencedThroughGeneration: number;
  #brokerGeneration: number;
  #bootId: string | null;
  #runState: string | null;
  #updatedAtMs: number;
  #lastStop?: LastStop;
  readonly #now: () => number;
  #dbAvailable = true;

  constructor(options: { readonly now?: () => number; readonly initial?: Partial<ControlStateSnapshot> } = {}) {
    this.#now = options.now ?? Date.now;
    this.#updatedAtMs = options.initial?.updatedAtMs ?? this.#now();
    this.#lastStop = options.initial?.lastStop;
    this.#stateGeneration = options.initial?.stateGeneration ?? 0;
    this.#fencedThroughGeneration = options.initial?.fencedThroughGeneration ?? 0;
    this.#brokerGeneration = options.initial?.brokerGeneration ?? 0;
    this.#bootId = options.initial?.bootId ?? null;
    this.#runState = options.initial?.runState ?? null;
    if (options.initial?.killed) this.#latches.killed = true;
    if (options.initial?.quarantined) this.#latches.quarantined = true;
    if (options.initial?.recoveryRequired) this.#latches.recovery_required = true;
    if (options.initial?.overlapObserved) this.#overlapObserved = true;
    for (const fp of options.initial?.revokedNodeFingerprints ?? []) this.#revoked.add(fp);
  }

  setDbAvailable(available: boolean): void {
    this.#dbAvailable = available;
  }

  snapshot(): ControlStateSnapshot {
    const { killed, quarantined, recovery_required: recoveryRequired } = this.#latches;
    return Object.freeze({
      mode: modeOf(killed, quarantined, recoveryRequired),
      stateGeneration: this.#stateGeneration,
      killed,
      quarantined,
      recoveryRequired,
      overlapObserved: this.#overlapObserved,
      revokedNodeFingerprints: Object.freeze([...this.#revoked].sort()),
      persisted: this.#dbAvailable,
      updatedAtMs: this.#updatedAtMs,
      ...(this.#lastStop && { lastStop: this.#lastStop }),
      fencedThroughGeneration: this.#fencedThroughGeneration,
      brokerGeneration: this.#brokerGeneration,
      bootId: this.#bootId,
      runState: this.#runState,
    });
  }

  isOperational(): boolean {
    const { killed, quarantined, recovery_required: recoveryRequired } = this.#latches;
    return !killed && !quarantined && !recoveryRequired && this.#dbAvailable;
  }

  isKeyRevoked(fingerprint: string): boolean {
    return this.#revoked.has(fingerprint);
  }

  async load(): Promise<boolean> {
    return this.#dbAvailable;
  }

  mergeRow(row: DurableControlRow): void {
    // BLOCKER-3: same guarded union as the PostgreSQL store — a row older
    // than the accepted snapshot never sets a latch (stale heartbeat after a
    // permit), and the single clearing path is a committed `permit()` CAS.
    const rowGen = toNumber(row.state_generation);
    if (rowGen >= this.#stateGeneration) {
      this.#latches.killed = Boolean(row.killed) || this.#latches.killed;
      this.#latches.quarantined = Boolean(row.quarantined) || this.#latches.quarantined;
      this.#latches.recovery_required = Boolean(row.recovery_required) || this.#latches.recovery_required;
      if (row.overlap_observed) this.#overlapObserved = true;
      this.#stateGeneration = rowGen;
      this.#fencedThroughGeneration = Math.max(this.#fencedThroughGeneration, toNumber(row.fenced_through_generation));
      this.#brokerGeneration = Math.max(this.#brokerGeneration, toNumber(row.broker_generation));
      this.#bootId = row.boot_id ?? this.#bootId;
      this.#runState = row.run_state ?? this.#runState;
      this.#updatedAtMs = toNumber(row.updated_at_ms) || this.#now();
      this.#lastStop = readLastStop(row.last_stop) ?? this.#lastStop;
    }
    for (const fp of row.revoked_node_fingerprints ?? []) this.#revoked.add(fp);
  }

  async schemaCompatible(): Promise<boolean> {
    return this.#dbAvailable;
  }

  isReady(): boolean {
    return this.#dbAvailable;
  }

  async restrict(latch: ControlLatch, options: RestrictOptions = {}): Promise<RestrictResult> {
    this.#latches[latch] = true;
    if (options.revokeKeyFingerprint) this.#revoked.add(options.revokeKeyFingerprint);
    for (const key of options.revokeAdditionalKeys ?? []) this.#revoked.add(key);
    if (options.overlapObserved) this.#overlapObserved = true;
    this.#stateGeneration += 1;
    this.#updatedAtMs = this.#now();
    this.#lastStop = stopFor(latch, this.#updatedAtMs) ?? this.#lastStop;
    this.#observer?.('local');
    return { fenced: true, persisted: this.#dbAvailable, stateGeneration: this.#stateGeneration };
  }

  async permit(
    op: RecoveryOp,
    expectedStateGeneration: number,
    currentKeyFingerprint: string,
    caller?: ControlCaller,
  ): Promise<Permitted> {
    if (this.#revoked.has(currentKeyFingerprint)) {
      return { ok: false, reason: op === 'unquarantine' ? 'key-rotation-required' : 'public-key-revoked' };
    }
    if (!this.#dbAvailable) return { ok: false, reason: 'store-unavailable' };
    // r4: the permissive CAS is generation-conditional in memory too.
    if (caller !== undefined) {
      if (this.#brokerGeneration !== caller.brokerGeneration || this.#bootId !== caller.bootId) {
        return { ok: false, reason: 'refused-state-changed' };
      }
      if (this.#runState !== 'running') return { ok: false, reason: 'refused-state-changed' };
      if (this.#fencedThroughGeneration < caller.brokerGeneration - 1) {
        return { ok: false, reason: 'recovery-unavailable' };
      }
    }
    const target = permitTarget[op];
    if (!latchFlag(this.#latches, target)) return { ok: false, reason: 'invalid-state' };
    if (this.#stateGeneration !== expectedStateGeneration) return { ok: false, reason: 'refused-state-changed' };
    this.#latches[target] = false;
    this.#stateGeneration += 1;
    this.#updatedAtMs = this.#now();
    return { ok: true, stateGeneration: this.#stateGeneration };
  }

  async refresh(): Promise<boolean> {
    return this.#dbAvailable;
  }

  pendingRestrictive(): boolean {
    return !this.#dbAvailable;
  }

  async flushPending(): Promise<boolean> {
    return this.#dbAvailable;
  }
}

export interface PgControlStateStoreOptions {
  readonly connectionString?: string;
  readonly pool?: ControlStatePool;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
  /** First background retry delay; doubles up to `retryMaxMs`. */
  readonly retryMs?: number;
}

interface Binding {
  stop?: LastStop;
  kill: boolean;
  quarantine: boolean;
  recovery: boolean;
  overlap: boolean;
  revoked: string[];
}

/**
 * PostgreSQL-backed latch store. A restrictive transition is applied to memory
 * in the same tick (0 ms) and then persisted; while persistence is outstanding
 * `pendingRestrictive()` is true, every permissive transition is refused, and a
 * background retry keeps trying until it commits.
 */
export class PgControlStateStore implements ControlStateStore {
  #observer?: (source: 'local' | DurableControlRow) => void;
  observeChanges(listener: (source: 'local' | DurableControlRow) => void) { this.#observer = listener; }
  readonly #pool: ControlStatePool;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  readonly #retryMs: number;
  readonly #latches: Record<ControlLatch, boolean> = {
    killed: false, quarantined: false, recovery_required: false,
  };
  /** Restrictive transitions issued here and not yet committed, as a bitmap. */
  #pending: Binding = { kill: false, quarantine: false, recovery: false, overlap: false, revoked: [] };
  readonly #revoked = new Set<string>();
  #overlapObserved = false;
  #stateGeneration = 0;
  #fencedThroughGeneration = 0;
  #brokerGeneration = 0;
  #bootId: string | null = null;
  #runState: 'running' | 'clean' | null = null;
  #updatedAtMs = 0;
  #lastStop?: LastStop;
  #loaded = false;
  #dbReachable = true;
  #retryDelayMs: number;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  /** MAJOR-10: single-flight guard — concurrent `restrict()` calls share one statement. */
  #flushInFlight: Promise<boolean> | undefined;
  #installingRecovery = false;

  constructor(options: PgControlStateStoreOptions) {
    this.#pool = options.pool ?? new pg.Pool({
      ...(options.connectionString === undefined ? {} : { connectionString: options.connectionString }),
      max: 2,
      connectionTimeoutMillis: 2_000,
      query_timeout: queryTimeoutMs,
      statement_timeout: queryTimeoutMs,
    });
    this.#log = options.log ?? (() => {});
    this.#pool.on?.('error', () => this.#log('Remote control-state pool error'));
    this.#now = options.now ?? Date.now;
    this.#retryMs = options.retryMs ?? retryDelayMs;
    this.#retryDelayMs = this.#retryMs;
  }

  snapshot(): ControlStateSnapshot {
    const killed = this.#latches.killed;
    const quarantined = this.#latches.quarantined;
    const recoveryRequired = this.#latches.recovery_required;
    return Object.freeze({
      mode: modeOf(killed, quarantined, recoveryRequired),
      stateGeneration: this.#stateGeneration,
      killed,
      quarantined,
      recoveryRequired,
      overlapObserved: this.#overlapObserved,
      revokedNodeFingerprints: Object.freeze([...this.#revoked].sort()),
      persisted: !this.pendingRestrictive(),
      ...(this.#installingRecovery && { installingRecovery: true }),
      updatedAtMs: this.#updatedAtMs,
      ...(this.#lastStop && { lastStop: this.#lastStop }),
      fencedThroughGeneration: this.#fencedThroughGeneration,
      brokerGeneration: this.#brokerGeneration,
      bootId: this.#bootId,
      runState: this.#runState,
    });
  }

  isOperational(): boolean {
    const killed = this.#latches.killed;
    const quarantined = this.#latches.quarantined;
    const recoveryRequired = this.#latches.recovery_required;
    return this.#loaded && !killed && !quarantined && !recoveryRequired && !this.pendingRestrictive();
  }

  isKeyRevoked(fingerprint: string): boolean {
    return this.#revoked.has(fingerprint);
  }

  pendingRestrictive(): boolean {
    const pending = this.#pending;
    return pending.kill || pending.quarantine || pending.recovery || pending.overlap || pending.revoked.length > 0;
  }

  async load(): Promise<boolean> {
    return this.#read();
  }

  async refresh(): Promise<boolean> {
    const read = await this.#read();
    if (read && this.pendingRestrictive()) void this.#flush();
    return read;
  }

  mergeRow(row: DurableControlRow): void {
    this.#mergeRow(row);
    this.#loaded = true;
    this.#dbReachable = true;
  }

  async schemaCompatible(): Promise<boolean> {
    try {
      const result = await this.#pool.query<{ exists?: boolean }>(controlStateSchemaCheckSql);
      if (result.rows[0]?.exists !== true) return false;
      this.#dbReachable = true;
      if (!this.#loaded) return await this.#read();
      return true;
    } catch {
      this.#dbReachable = false;
      return false;
    }
  }

  async isReady(): Promise<boolean> {
    if (!this.#loaded) return await this.schemaCompatible();
    try {
      await this.#pool.query('select 1');
      this.#dbReachable = true;
      if (this.pendingRestrictive()) void this.#flush();
      return true;
    } catch {
      this.#dbReachable = false;
      return false;
    }
  }

  async restrict(latch: ControlLatch, options: RestrictOptions = {}): Promise<RestrictResult> {
    // 0 ms local fence, before any await: the latch is effective immediately.
    // BLOCKER-4: the generation is NOT invented here. It stays at the last
    // durable value until the flush below commits and the `RETURNING
    // state_generation` row is adopted — so the snapshot never advertises a
    // generation PostgreSQL has not confirmed.
    // Installing the clock latch starts a recovery hold. A second restriction
    // or a failed first write must take precedence over that hold.
    this.#installingRecovery = latch === 'recovery_required' && options.reason === 'clock-uncertain' &&
      !this.#latches.recovery_required && !this.pendingRestrictive() &&
      !options.revokeKeyFingerprint && !options.revokeAdditionalKeys?.length;
    this.#latches[latch] = true;
    if (latch === 'quarantined' && options.overlapObserved) this.#overlapObserved = true;
    const fingerprint = options.revokeKeyFingerprint;
    if (fingerprint) this.#revoked.add(fingerprint);
    this.#updatedAtMs = this.#now();

    const binding = this.#pending;
    const stop = stopFor(latch, this.#updatedAtMs);
    if (stop) binding.stop = this.#lastStop = stop;
    if (latch === 'killed') binding.kill = true;
    if (latch === 'quarantined') binding.quarantine = true;
    if (latch === 'recovery_required') binding.recovery = true;
    if (latch === 'quarantined' && options.overlapObserved) binding.overlap = true;
    if (fingerprint && !binding.revoked.includes(fingerprint)) binding.revoked.push(fingerprint);
    for (const key of options.revokeAdditionalKeys ?? []) {
      this.#revoked.add(key);
      if (!binding.revoked.includes(key)) binding.revoked.push(key);
    }

    // A heartbeat can return while the local write is still pending.
    this.#observer?.('local');
    const persisted = await this.#flush();
    this.#installingRecovery = false;
    return { fenced: true, persisted, stateGeneration: this.#stateGeneration };
  }

  async permit(
    op: RecoveryOp,
    expectedStateGeneration: number,
    currentKeyFingerprint: string,
    caller?: ControlCaller,
  ): Promise<Permitted> {
    // A recovery needs a confirmed generation, a reachable database and no
    // unpersisted restrictive transition (§4.3.8, §4.3.9). r4: without the
    // caller's generation/boot identity the CAS cannot be armed at all.
    if (this.pendingRestrictive()) return { ok: false, reason: 'recovery-unavailable' };
    if (!this.#dbReachable || !this.#loaded) return { ok: false, reason: 'store-unavailable' };
    if (caller === undefined) return { ok: false, reason: 'recovery-unavailable' };
    const target = permitTarget[op];
    if (this.#revoked.has(currentKeyFingerprint)) {
      return { ok: false, reason: op === 'unquarantine' ? 'key-rotation-required' : 'public-key-revoked' };
    }
    try {
      const result = await this.#pool.query<{ state_generation: number | string }>(
        controlStatePermitSql(target),
        [
          expectedStateGeneration,
          caller.brokerGeneration,
          caller.bootId,
          currentKeyFingerprint,
          new Date(this.#now()).toISOString(),
        ],
      );
      const row = result.rows[0];
      if (!row) {
        // Zero rows: the captured generation, the caller generation/boot, the
        // run state, the watermark, the latch or the key eligibility failed.
        // A restrictive transition moved the state: refused-state-changed.
        const refreshed = await this.#read();
        if (refreshed && this.#latches[target]) return { ok: false, reason: 'refused-state-changed' };
        return { ok: false, reason: 'invalid-state' };
      }
      // BLOCKER-3: the single clearing path. The latch is cleared locally only
      // on a committed CAS; a later stale row can never resurrect it because
      // merges refuse latch flags older than the adopted generation.
      const committed = toNumber(row.state_generation);
      // A heartbeat may already have merged a newer restriction. Never
      // erase it, even for the duration of the reload.
      const restrictedAgain = target === 'killed' ? this.#pending.kill :
        target === 'quarantined' ? this.#pending.quarantine : this.#pending.recovery;
      if (this.#stateGeneration <= committed && !restrictedAgain) {
        this.#latches[target] = false;
      }
      this.#stateGeneration = Math.max(this.#stateGeneration, committed);
      // Reload so the cleared latch and the new generation are both durable facts.
      const refreshed = await this.#read();
      if (!refreshed) return { ok: false, reason: 'store-unavailable' };
      return { ok: true, stateGeneration: toNumber(row.state_generation) };
    } catch {
      this.#dbReachable = false;
      return { ok: false, reason: 'store-unavailable' };
    }
  }

  async flushPending(): Promise<boolean> {
    return this.#flush();
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#clearRetry();
    await this.#pool.end?.();
  }

  /**
   * Reads the durable row and merges it with local latches. A latch is the
   * union of the durable flag and the local one, so a latch that is still
   * unpersisted is never cleared by a stale read, and a latch set by another
   * broker is picked up here.
   */
  async #read(): Promise<boolean> {
    try {
      const result = await this.#pool.query<ControlStateRow>(controlStateSelectSql);
      this.#dbReachable = true;
      const row = result.rows[0];
      if (row) {
        this.#mergeRow(row);
        this.#observer?.(row);
      }
      else {
        this.#loaded = false;
        this.#log('Remote control row missing. Restore the singleton before serving data.');
        return false;
      }
      this.#loaded = true;
      return true;
    } catch {
      this.#dbReachable = false;
      return false;
    }
  }

  /**
   * BLOCKER-3: merges a durable row with local state as a guarded union —
   * `local || durable || pending` — applied ONLY when the row's
   * `state_generation` is at least the accepted snapshot generation. A row
   * read before a restrictive transition committed, but processed after that
   * transition's flush cleared the pending bitmap, must never clear the live
   * latch (§4.3.8 rule 1). The single clearing path is a committed
   * `permit()` CAS, never a merge. Revoked fingerprints are additive and
   * always unioned: no operation ever removes one.
   */
  #mergeRow(row: DurableControlRow): void {
    const pending = this.#pending;
    const rowGen = toNumber(row.state_generation);
    if (rowGen >= this.#stateGeneration) {
      this.#latches.killed = this.#latches.killed || Boolean(row.killed) || pending.kill;
      this.#latches.quarantined = this.#latches.quarantined || Boolean(row.quarantined) || pending.quarantine;
      this.#latches.recovery_required =
        this.#latches.recovery_required || Boolean(row.recovery_required) || pending.recovery;
      this.#overlapObserved = this.#overlapObserved || Boolean(row.overlap_observed) || pending.overlap;
      this.#stateGeneration = rowGen;
      this.#fencedThroughGeneration = Math.max(this.#fencedThroughGeneration, toNumber(row.fenced_through_generation));
      this.#brokerGeneration = Math.max(this.#brokerGeneration, toNumber(row.broker_generation));
      this.#bootId = row.boot_id ?? this.#bootId;
      this.#runState = row.run_state ?? this.#runState;
      this.#updatedAtMs = toNumber(row.updated_at_ms) || this.#now();
      this.#lastStop = pending.stop ?? readLastStop(row.last_stop) ?? this.#lastStop;
    } else {
      // Stale row: it can add nothing but fingerprints. Unpersisted local
      // transitions stay fenced regardless of what it claims.
      this.#latches.killed = this.#latches.killed || pending.kill;
      this.#latches.quarantined = this.#latches.quarantined || pending.quarantine;
      this.#latches.recovery_required = this.#latches.recovery_required || pending.recovery;
      this.#overlapObserved = this.#overlapObserved || pending.overlap;
    }
    for (const fp of row.revoked_node_fingerprints ?? []) this.#revoked.add(fp);
    for (const fp of pending.revoked) this.#revoked.add(fp);
  }

  /**
   * BLOCKER-4: persists every outstanding restrictive transition and adopts
   * the durable `state_generation` from `RETURNING` — never an invented
   * local value. Coalesced transitions commit as one durable increment, so a
   * double restrict during an outage advances both sides together and the
   * post-recovery CAS matches the snapshot generation. `true` when none remain.
   *
   * MAJOR-10: single-flight with snapshot-and-clear. Concurrent callers share
   * one in-flight statement; the commit clears only the bindings the statement
   * carried, so a transition issued (or a flush that failed) during the await
   * stays pending and is retried instead of being reported persisted.
   * A waiter whose in-flight statement failed retries immediately rather
   * than after the scheduled backoff; N concurrent callers during an outage
   * therefore drive up to N serialized immediate attempts before the timer
   * path takes over — bounded by concurrent callers, fail-closed throughout.
   */
  async #flush(): Promise<boolean> {
    for (;;) {
      if (this.#closed) return !this.pendingRestrictive();
      if (!this.pendingRestrictive()) return true;
      const inFlight = this.#flushInFlight;
      if (inFlight) {
        try {
          await inFlight;
        } catch {
          // The settlement below re-evaluates pending; a failure already
          // scheduled its own retry.
        }
        continue;
      }
      const task = this.#flushOnce();
      this.#flushInFlight = task;
      try {
        return await task;
      } finally {
        if (this.#flushInFlight === task) this.#flushInFlight = undefined;
      }
    }
  }

  async #flushOnce(): Promise<boolean> {
    const pending = this.#pending;
    // Snapshot what this statement carries: transitions issued during the
    // await are not in this snapshot and stay pending on success.
    const carried: Binding = {
      stop: pending.stop,
      kill: pending.kill,
      quarantine: pending.quarantine,
      recovery: pending.recovery,
      overlap: pending.overlap,
      revoked: [...pending.revoked],
    };
    if (!carried.kill && !carried.quarantine && !carried.recovery && !carried.overlap && carried.revoked.length === 0) {
      return true;
    }
    try {
      const result = await this.#pool.query<{ state_generation: number | string }>(controlStateRestrictSql, [
        carried.kill,
        carried.quarantine,
        carried.recovery,
        carried.overlap,
        carried.revoked,
        new Date(this.#updatedAtMs).toISOString(),
        carried.stop ?? null,
      ]);
      const adopted = result.rows[0] !== undefined ? toNumber(result.rows[0].state_generation) : NaN;
      if (!Number.isSafeInteger(adopted)) {
        // The singleton row is missing: without a durable generation the
        // transition stays pending and is retried, never invented.
        this.#dbReachable = false;
        this.#scheduleRetry();
        return false;
      }
      // Adopt the durable generation, then clear only the bindings this
      // statement carried; a transition issued during the await keeps its own
      // flag and is retried.
      this.#stateGeneration = Math.max(this.#stateGeneration, adopted);
      if (pending.stop === carried.stop) pending.stop = undefined;
      if (carried.kill && pending.stop?.reason !== 'owner-kill') pending.kill = false;
      if (carried.quarantine) pending.quarantine = false;
      if (carried.recovery && pending.stop?.reason !== 'recovery') pending.recovery = false;
      if (carried.overlap) pending.overlap = false;
      if (carried.revoked.length > 0) {
        const carriedSet = new Set(carried.revoked);
        pending.revoked = pending.revoked.filter((fp) => !carriedSet.has(fp));
      }
      this.#dbReachable = true;
      this.#retryDelayMs = this.#retryMs;
      this.#clearRetry();
      const stillPending = this.pendingRestrictive();
      if (stillPending) this.#scheduleRetry();
      this.#observer?.('local');
      return !stillPending;
    } catch {
      this.#dbReachable = false;
      this.#scheduleRetry();
      return false;
    }
  }

  #scheduleRetry(): void {
    if (this.#closed || this.#retryTimer) return;
    const delay = this.#retryDelayMs;
    this.#retryDelayMs = Math.min(retryMaxMs, Math.max(this.#retryMs, delay * 2));
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      void this.#flush();
    }, delay);
    this.#retryTimer.unref();
  }

  #clearRetry(): void {
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = undefined;
    }
  }
}

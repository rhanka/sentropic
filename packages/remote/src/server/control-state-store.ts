import { createHash, randomBytes, randomUUID } from 'node:crypto';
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
 * - restrictive transitions (`kill`, `quarantine`, `revoke key`) are unconditional, commutative and idempotent;
 *   they are applied in memory first (0 ms) and never refused;
 * - permissive transitions (`reactivate`, `unquarantine`) are a compare-and-swap on `state_generation`, clear
 *   exactly one latch, and refuse when a restrictive transition is still
 *   unpersisted.
 *
 * No operation in this module ever removes an entry from
 * `revoked_node_fingerprints`.
 */

export type ControlLatch = 'killed' | 'quarantined';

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
  readonly orderId?: string;
  readonly mode: ControlMode;
  /** Monotonic, incremented by every transition. */
  readonly stateGeneration: number;
  readonly killed: boolean;
  readonly quarantined: boolean;
  /** Two authenticated links overlapped. Not a proof of key compromise (§4.3.6). */
  readonly overlapObserved: boolean;
  readonly revokedNodeFingerprints: readonly string[];
  /** `true` when every restrictive transition issued so far is persisted. */
  readonly persisted: boolean;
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

interface OrderReceipt {
  readonly operation: ControlLatch | RecoveryOp;
  readonly generation: string;
  readonly outcome: 'applied';
  readonly revoked?: readonly string[];
  /** `false` on a release that found no numbered stop after the previous release. Absent on older receipts. */
  readonly attributed?: boolean;
}

const canonicalGeneration = /^(0|[1-9][0-9]{0,18})$/u;

/** §4: the last applied release and the stop it leaves attributable. */
export interface StopSelection {
  /** Greatest generation of an applied reactivate, or 0. */
  readonly releasedThrough: bigint;
  /** Greatest applied stop strictly after that release, if the history is consistent. */
  readonly orderId?: string;
  /** `false` when a receipt has a non-canonical, duplicate or future generation. */
  readonly consistent: boolean;
}

/**
 * One decision for both stores. Only applied stops and releases count;
 * quarantine, unquarantine, object order, boot numbers and wall time are
 * ignored. A stop at or before the last release can never be displayed or
 * acknowledged again, even while a later unnumbered stop holds the latch.
 * `floor` is a release boundary already accepted: an older row never lowers it.
 */
export function selectStop(orders: Readonly<Record<string, OrderReceipt>>, rowGeneration: number,
  floor = 0n): StopSelection {
  let releasedThrough = floor;
  let consistent = Number.isSafeInteger(rowGeneration) && rowGeneration >= 0;
  const ceiling = consistent ? BigInt(rowGeneration) : 0n;
  const seen = new Set<bigint>();
  const stops: Array<[string, bigint]> = [];
  for (const [id, receipt] of Object.entries(orders)) {
    if (receipt?.outcome !== 'applied' || (receipt.operation !== 'killed' && receipt.operation !== 'reactivate')) continue;
    if (typeof receipt.generation !== 'string' || !canonicalGeneration.test(receipt.generation)) {
      consistent = false;
      continue;
    }
    const generation = BigInt(receipt.generation);
    if (generation > ceiling || seen.has(generation)) consistent = false;
    seen.add(generation);
    if (receipt.operation === 'reactivate') {
      if (generation > releasedThrough) releasedThrough = generation;
    } else stops.push([id, generation]);
  }
  let orderId: string | undefined;
  let latest = -1n;
  for (const [id, generation] of stops) {
    if (generation > releasedThrough && generation <= ceiling && generation > latest) {
      latest = generation;
      orderId = id;
    }
  }
  return { releasedThrough, consistent, ...(consistent && orderId !== undefined && { orderId }) };
}

export interface RestrictOptions {
  readonly orderId?: string;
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
  registerLink?(id: string, fingerprint: string, owner: ControlCaller): Promise<boolean>;
  forgetLink?(id: string): Promise<void>;
  /**
   * Shared proof that no other server process can hold a workstation link:
   * the durable row still names this caller's generation and boot, running,
   * and the watermark shows every predecessor fenced (its authority expired,
   * its linked keys erased), with no latch and the key not revoked, as
   * `registerLink` requires. `false` on any doubt, including a failed read.
   */
  holdsLinkAuthority?(owner: ControlCaller, fingerprint: string): Promise<boolean>;
  receipt?(orderId: string): OrderReceipt | undefined;
  /** §4: the accepted release boundary, and whether the receipt history was consistent. */
  stopHistory?(): { readonly releasedThrough: bigint; readonly consistent: boolean };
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
    orderId?: string,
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

export const controlStateSelectSql =
  'select killed, quarantined, overlap_observed, ' +
  'revoked_node_fingerprints, state_generation, broker_generation, fenced_through_generation, ' +
  'boot_id, run_state, last_stop, control_orders, ' +
  'extract(epoch from heartbeat_at) * 1000 as heartbeat_at_ms, ' +
  'extract(epoch from updated_at) * 1000 as updated_at_ms ' +
  'from remote.v1_control_state where singleton_id = true';

/**
 * Restrictive transition. No condition on any generation, so it is commutative
 * and idempotent, and an array union so a fingerprint is only ever added.
 * BLOCKER-4: the statement returns the durable generation and the store
 * adopts it on commit — the generation is never invented locally.
 */
// A second page or a successor may request revocation after the first
// stop has detached every socket. Keep that set until the owner releases it.
const revocations =
  'array(select distinct fp from unnest($5::text[] || case when $1 and cardinality($5::text[]) > 0 ' +
  "then array(select value from jsonb_each_text(linked_keys)) else '{}'::text[] end) as fp order by fp)";

export const controlStateRestrictSql =
  'update remote.v1_control_state set ' +
  'killed = killed or $1, ' +
  'quarantined = quarantined or $2, ' +
  'control_orders = control_orders || jsonb_build_object($3::text, jsonb_build_object(' +
  "'operation', case when $1 then 'killed' else 'quarantined' end, 'generation', (state_generation + 1)::text, " +
  "'outcome', 'applied', 'revoked', " + revocations + ")), " +
  'overlap_observed = overlap_observed or $4, ' +
  "revoked_node_fingerprints = (select coalesce(array_agg(distinct fp order by fp), '{}'::text[]) " +
  'from unnest(remote.v1_control_state.revoked_node_fingerprints || ' + revocations + ') as fp), ' +
  'state_generation = state_generation + 1, ' +
  'last_stop = coalesce($7::jsonb, last_stop), ' +
  'updated_at = $6::timestamptz ' +
  'where singleton_id = true and not (control_orders ? $3::text) ' +
  'returning *';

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
  // The passkey can reopen only the authenticated links the stop detached.
  // Capture their keys before clearing linked_keys in this same CAS.
  // A release lifts an attributable stop only if a numbered stop was applied
  // after the previous release. An older site's unnumbered stop leaves none.
  const generationOf = (alias: string) =>
    `case when ${alias}.value->>'generation' ~ '^[0-9]{1,18}$' then (${alias}.value->>'generation')::bigint end`;
  const attributed = "exists (select 1 from jsonb_each(control_orders) s where s.value->>'operation' = 'killed' " +
    "and s.value->>'outcome' = 'applied' and " + generationOf('s') + ' > coalesce((select max(' + generationOf('r') + ') ' +
    "from jsonb_each(control_orders) r where r.value->>'operation' = 'reactivate' and r.value->>'outcome' = 'applied'), 0))";
  const reopen = latch === 'killed'
    ? ", 'reopenedAt', $5::timestamptz, 'resumeKeys', case when not quarantined then " +
      "(select jsonb_agg(distinct value) from jsonb_each_text(linked_keys)) end, 'attributed', " + attributed
    : '';
  return 'update remote.v1_control_state set ' +
    latch + ' = false, ' +
    (latch === 'killed' ? "linked_keys = '{}'::jsonb, " : '') +
    'state_generation = state_generation + 1, ' +
    'control_orders = control_orders || jsonb_build_object($6::text, jsonb_build_object(' +
    "'operation', '" + (latch === 'killed' ? 'reactivate' : 'unquarantine') + "', " +
    "'generation', (state_generation + 1)::text, 'outcome', 'applied'" + reopen + ")), " +
    'updated_at = $5::timestamptz ' +
    'where singleton_id = true ' +
    'and not (control_orders ? $6::text) and state_generation = $1 ' +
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
  control_orders?: Record<string, OrderReceipt>;
  last_stop?: unknown;
  killed: boolean;
  quarantined: boolean;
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
  readonly control_orders?: Record<string, OrderReceipt>;
  readonly last_stop?: unknown;
  readonly killed?: boolean;
  readonly quarantined?: boolean;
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
  return Object.freeze({ reason: 'owner-kill', at });
}

function modeOf(killed: boolean, quarantined: boolean): ControlMode {
  if (killed) return 'killed';
  if (quarantined) return 'quarantined';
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
    killed: false, quarantined: false,
  };
  readonly #orders = new Map<string, OrderReceipt>();
  #orderId?: string;
  #releasedThrough = 0n;
  #consistent = true;
  receipt(id: string) { return this.#orders.get(id); }
  stopHistory() { return { releasedThrough: this.#releasedThrough, consistent: this.#consistent }; }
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
    this.#orderId = options.initial?.orderId;
    this.#stateGeneration = options.initial?.stateGeneration ?? 0;
    this.#fencedThroughGeneration = options.initial?.fencedThroughGeneration ?? 0;
    this.#brokerGeneration = options.initial?.brokerGeneration ?? 0;
    this.#bootId = options.initial?.bootId ?? null;
    this.#runState = options.initial?.runState ?? null;
    if (options.initial?.killed) this.#latches.killed = true;
    if (options.initial?.quarantined) this.#latches.quarantined = true;
    if (options.initial?.overlapObserved) this.#overlapObserved = true;
    for (const fp of options.initial?.revokedNodeFingerprints ?? []) this.#revoked.add(fp);
  }

  setDbAvailable(available: boolean): void {
    this.#dbAvailable = available;
  }

  snapshot(): ControlStateSnapshot {
    const { killed, quarantined } = this.#latches;
    return Object.freeze({
      mode: modeOf(killed, quarantined),
      stateGeneration: this.#stateGeneration,
      killed,
      quarantined,
      overlapObserved: this.#overlapObserved,
      revokedNodeFingerprints: Object.freeze([...this.#revoked].sort()),
      persisted: this.#dbAvailable,
      ...(killed && this.#orderId && { orderId: this.#orderId }),
      updatedAtMs: this.#updatedAtMs,
      // A stop with no attributable order shows neither its order nor a time.
      ...(this.#lastStop && (!killed || this.#orderId) && { lastStop: this.#lastStop }),
      fencedThroughGeneration: this.#fencedThroughGeneration,
      brokerGeneration: this.#brokerGeneration,
      bootId: this.#bootId,
      runState: this.#runState,
    });
  }

  isOperational(): boolean {
    const { killed, quarantined } = this.#latches;
    return !killed && !quarantined && this.#dbAvailable;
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
      if (row.overlap_observed) this.#overlapObserved = true;
      this.#stateGeneration = rowGen;
      this.#fencedThroughGeneration = Math.max(this.#fencedThroughGeneration, toNumber(row.fenced_through_generation));
      this.#brokerGeneration = Math.max(this.#brokerGeneration, toNumber(row.broker_generation));
      this.#bootId = row.boot_id ?? this.#bootId;
      this.#runState = row.run_state ?? this.#runState;
      this.#updatedAtMs = toNumber(row.updated_at_ms) || this.#now();
      this.#lastStop = readLastStop(row.last_stop) ?? this.#lastStop;
      if (row.control_orders) {
        for (const [id, receipt] of Object.entries(row.control_orders)) this.#orders.set(id, receipt);
        this.#selectStop();
      }
    }
    for (const fp of row.revoked_node_fingerprints ?? []) this.#revoked.add(fp);
  }

  #selectStop(): void {
    const selection = selectStop(Object.fromEntries(this.#orders), this.#stateGeneration, this.#releasedThrough);
    this.#releasedThrough = selection.releasedThrough;
    this.#consistent = selection.consistent;
    this.#orderId = this.#latches.killed ? selection.orderId : undefined;
  }

  async schemaCompatible(): Promise<boolean> {
    return this.#dbAvailable;
  }

  isReady(): boolean {
    return this.#dbAvailable;
  }

  async restrict(latch: ControlLatch, options: RestrictOptions = {}): Promise<RestrictResult> {
    const id = options.orderId ?? randomBytes(16).toString('base64url');
    if (this.#orders.has(id)) return { fenced: true, persisted: true, stateGeneration: this.#stateGeneration };
    this.#latches[latch] = true;
    if (latch === 'killed') this.#orderId = id;
    if (options.revokeKeyFingerprint) this.#revoked.add(options.revokeKeyFingerprint);
    for (const key of options.revokeAdditionalKeys ?? []) this.#revoked.add(key);
    if (options.overlapObserved) this.#overlapObserved = true;
    this.#stateGeneration += 1;
    this.#updatedAtMs = this.#now();
    this.#lastStop = stopFor(latch, this.#updatedAtMs) ?? this.#lastStop;
    if (this.#dbAvailable) this.#orders.set(id, { operation: latch, generation: String(this.#stateGeneration),
      outcome: 'applied', revoked: options.revokeKeyFingerprint ? [options.revokeKeyFingerprint] : [] });
    this.#observer?.('local');
    return { fenced: true, persisted: this.#dbAvailable, stateGeneration: this.#stateGeneration };
  }

  async permit(
    op: RecoveryOp,
    expectedStateGeneration: number,
    currentKeyFingerprint: string,
    caller?: ControlCaller,
    orderId: string = randomUUID(),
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
    const attributed = op === 'reactivate' ? { attributed: selectStop(Object.fromEntries(this.#orders),
      this.#stateGeneration, this.#releasedThrough).orderId !== undefined } : {};
    this.#latches[target] = false;
    this.#stateGeneration += 1;
    this.#updatedAtMs = this.#now();
    this.#orders.set(orderId, { operation: op, generation: String(this.#stateGeneration), outcome: 'applied', ...attributed });
    if (op === 'reactivate') {
      this.#releasedThrough = BigInt(this.#stateGeneration);
      this.#orderId = undefined;
    }
    this.#observer?.('local');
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
  readonly onStopCommit?: (orderId: string) => void;
  readonly connectionString?: string;
  readonly pool?: ControlStatePool;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
  /** First background retry delay; doubles up to `retryMaxMs`. */
  readonly retryMs?: number;
}

interface Binding {
  latch: ControlLatch;
  at: number;
  overlap: boolean;
  revoked: string[];
}

/**
 * PostgreSQL-backed latch store. A restrictive transition is applied to memory
 * in the same tick (0 ms) and then persisted; while persistence is outstanding
 * `pendingRestrictive()` is true, every permissive transition is refused, and a
 * background retry keeps trying until it commits.
 */
/**
 * The link question's shared proof. A newer claim changes the generation or the
 * boot; a predecessor that may still hold a socket is fenced only once the
 * watermark reaches it, after the 7 s barrier outlasted its 6 s authority.
 */
export const controlStateHoldsLinkAuthoritySql =
  'select 1 from remote.v1_control_state where singleton_id and broker_generation = $1 and boot_id = $2 ' +
  "and run_state = 'running' and fenced_through_generation >= $1 - 1 " +
  'and not killed and not quarantined and not ($3 = any(revoked_node_fingerprints))';

export class PgControlStateStore implements ControlStateStore {
  #observer?: (source: 'local' | DurableControlRow) => void;
  observeChanges(listener: (source: 'local' | DurableControlRow) => void) { this.#observer = listener; }
  readonly #onStopCommit?: (orderId: string) => void;
  readonly #pool: ControlStatePool;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  readonly #retryMs: number;
  readonly #latches: Record<ControlLatch, boolean> = {
    killed: false, quarantined: false,
  };
  readonly #pending = new Map<string, Binding>();
  readonly #revoked = new Set<string>();
  #overlapObserved = false;
  #stateGeneration = 0;
  #fencedThroughGeneration = 0;
  #brokerGeneration = 0;
  #bootId: string | null = null;
  #runState: 'running' | 'clean' | null = null;
  #updatedAtMs = 0;
  #lastStop?: LastStop;
  #orders: Record<string, OrderReceipt> = {};
  #orderId?: string;
  #releasedThrough = 0n;
  #consistent = true;
  receipt(id: string) { return Object.hasOwn(this.#orders, id) ? this.#orders[id] : undefined; }
  stopHistory() { return { releasedThrough: this.#releasedThrough, consistent: this.#consistent }; }
  #loaded = false;
  #dbReachable = true;
  #retryDelayMs: number;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  /** MAJOR-10: single-flight guard — concurrent `restrict()` calls share one statement. */
  #flushInFlight: Promise<boolean> | undefined;

  constructor(options: PgControlStateStoreOptions) {
    this.#onStopCommit = options.onStopCommit;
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
    const pending = [...this.#pending.values()];
    const killed = this.#latches.killed || pending.some(order => order.latch === 'killed');
    let orderId = killed ? this.#orderId : undefined;
    for (const [id, order] of this.#pending) if (order.latch === 'killed') orderId = id;
    const quarantined = this.#latches.quarantined || pending.some(order => order.latch === 'quarantined');
    // Saved time belongs to the durable attributed stop only: never to a
    // pending order, never to a stop the last release already lifted.
    const pendingStop = pending.some(order => order.latch === 'killed');
    const timed = !killed || (this.#latches.killed && this.#orderId !== undefined && !pendingStop);
    return Object.freeze({
      mode: modeOf(killed, quarantined),
      stateGeneration: this.#stateGeneration,
      killed,
      quarantined,
      overlapObserved: this.#overlapObserved || pending.some(order => order.overlap),
      revokedNodeFingerprints: Object.freeze([...new Set([...this.#revoked, ...pending.flatMap(order => order.revoked)])].sort()),
      persisted: !this.pendingRestrictive(),
      ...(orderId && { orderId }),
      updatedAtMs: this.#updatedAtMs,
      ...(this.#lastStop && timed && { lastStop: this.#lastStop }),
      fencedThroughGeneration: this.#fencedThroughGeneration,
      brokerGeneration: this.#brokerGeneration,
      bootId: this.#bootId,
      runState: this.#runState,
    });
  }

  isOperational(): boolean {
    const killed = this.#latches.killed;
    const quarantined = this.#latches.quarantined;
    return this.#loaded && !killed && !quarantined && !this.pendingRestrictive();
  }

  isKeyRevoked(fingerprint: string): boolean {
    return this.#revoked.has(fingerprint) || [...this.#pending.values()].some(order => order.revoked.includes(fingerprint));
  }

  pendingRestrictive(): boolean {
    return this.#pending.size > 0;
  }

  async registerLink(id: string, fingerprint: string, owner: ControlCaller): Promise<boolean> {
    try {
      const result = await this.#pool.query(
        'update remote.v1_control_state set linked_keys = linked_keys || jsonb_build_object($1::text, $2::text) ' +
        "where singleton_id and broker_generation = $3 and boot_id = $4 and run_state = 'running' " +
        'and not killed and not quarantined and not ($2 = any(revoked_node_fingerprints))',
        [id, fingerprint, owner.brokerGeneration, owner.bootId]);
      return result.rowCount === 1;
    } catch { return false; }
  }

  async holdsLinkAuthority(owner: ControlCaller, fingerprint: string): Promise<boolean> {
    try {
      const result = await this.#pool.query(controlStateHoldsLinkAuthoritySql, [owner.brokerGeneration, owner.bootId, fingerprint]);
      return result.rowCount === 1;
    } catch { return false; }
  }

  async forgetLink(id: string) {
    if (this.snapshot().killed) return;
    try {
      await this.#pool.query(
        'update remote.v1_control_state set linked_keys = linked_keys - $1::text ' +
        'where singleton_id and not killed and boot_id = $2 and linked_keys ? $1::text', [id, this.#bootId]);
    } catch { this.#log('Remote could not retire a link fingerprint before the next takeover'); }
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
    const id = options.orderId ?? randomBytes(16).toString('base64url');
    if (!this.receipt(id) && !this.#pending.has(id)) {
      const revoked = new Set(options.revokeAdditionalKeys);
      if (options.revokeKeyFingerprint) revoked.add(options.revokeKeyFingerprint);
      this.#pending.set(id, { latch, at: this.#now(), overlap: !!options.overlapObserved, revoked: [...revoked] });
      this.#observer?.('local');
    }
    const persisted = await this.#flush();
    return { fenced: true, persisted, stateGeneration: this.#stateGeneration };
  }

  async permit(
    op: RecoveryOp,
    expectedStateGeneration: number,
    currentKeyFingerprint: string,
    caller?: ControlCaller,
    orderId: string = randomUUID(),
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
          new Date(this.#now()).toISOString(), orderId,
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
      if (this.#stateGeneration <= committed) {
        this.#latches[target] = false;
      }
      this.#stateGeneration = Math.max(this.#stateGeneration, committed);
      // A retry of a released order must not see a cleared latch with a stale boundary.
      if (op === 'reactivate' && BigInt(committed) > this.#releasedThrough) this.#releasedThrough = BigInt(committed);
      this.#observer?.('local');
      // Reload so the cleared latch and the new generation are both durable facts.
      const refreshed = await this.#read();
      if (!refreshed) return { ok: false, reason: 'store-unavailable' };
      return { ok: true, stateGeneration: toNumber(row.state_generation) };
    } catch {
      // The response can be lost after COMMIT. Never repeat the release.
      if (await this.#read()) {
        const receipt = this.receipt(orderId);
        if (receipt?.operation === op && Number(receipt.generation) === expectedStateGeneration + 1) {
          return { ok: true, stateGeneration: Number(receipt.generation) };
        }
      }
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

  // Pending orders overlay this durable snapshot until their own receipts
  // arrive. A delayed row cannot overwrite a newer decision in either direction.
  #mergeRow(row: DurableControlRow): void {
    const rowGen = toNumber(row.state_generation);
    if (rowGen >= this.#stateGeneration) {
      if (row.killed !== undefined) this.#latches.killed = row.killed;
      if (row.control_orders) {
        this.#orders = row.control_orders;
        // JSONB object order carries no chronology. A takeover also advances
        // state_generation, so the current stop may predate that generation.
        // Every accepted full row selects again: a stop that the last release
        // lifted is never shown while a later unnumbered stop holds the latch.
        const selection = selectStop(row.control_orders, rowGen, this.#releasedThrough);
        this.#releasedThrough = selection.releasedThrough;
        this.#consistent = selection.consistent;
        this.#orderId = this.#latches.killed ? selection.orderId : undefined;
      }
      if (row.quarantined !== undefined) this.#latches.quarantined = row.quarantined;
      this.#overlapObserved ||= Boolean(row.overlap_observed);
      for (const id of this.#pending.keys()) {
        const receipt = this.receipt(id);
        if (!receipt) continue;
        this.#pending.delete(id);
        if (receipt.operation === 'killed') {
          try { this.#onStopCommit?.(id); } catch { this.#log('Remote stop outcome audit unavailable'); }
        }
      }
      this.#stateGeneration = rowGen;
      this.#fencedThroughGeneration = Math.max(this.#fencedThroughGeneration, toNumber(row.fenced_through_generation));
      this.#brokerGeneration = Math.max(this.#brokerGeneration, toNumber(row.broker_generation));
      this.#bootId = row.boot_id ?? this.#bootId;
      this.#runState = row.run_state ?? this.#runState;
      this.#updatedAtMs = toNumber(row.updated_at_ms) || this.#now();
      const stop = readLastStop(row.last_stop);
      if (stop?.reason === 'owner-kill') this.#lastStop = stop;
    }
    for (const fp of row.revoked_node_fingerprints ?? []) this.#revoked.add(fp);
  }

  // A single writer drains distinct orders in intake order. The row lock
  // serializes competing brokers and the SQL predicate excludes replays.
  async #flush(): Promise<boolean> {
    if (this.#flushInFlight) return this.#flushInFlight;
    this.#flushInFlight = this.#drain().finally(() => {
      this.#flushInFlight = undefined;
      if (this.pendingRestrictive()) this.#scheduleRetry();
    });
    return this.#flushInFlight;
  }

  async #drain(): Promise<boolean> {
    for (const [id, order] of this.#pending) {
      if (this.#closed) return false;
      try {
        const { rows } = await this.#pool.query<DurableControlRow>(controlStateRestrictSql, [
          order.latch === 'killed', order.latch === 'quarantined', id, order.overlap,
          order.revoked, new Date(order.at).toISOString(), stopFor(order.latch, order.at) ?? null,
        ]);
        if (rows[0]) this.#mergeRow(rows[0]);
      } catch {
        this.#dbReachable = false;
      }
      // A zero-row update can be a retry after a lost COMMIT answer.
      if (!this.receipt(id)) await this.#read();
      if (!this.receipt(id)) return false;
      this.#dbReachable = true;
      this.#retryDelayMs = this.#retryMs;
      this.#clearRetry();
      this.#observer?.('local');
    }
    return true;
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

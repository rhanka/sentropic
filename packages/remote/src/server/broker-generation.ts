import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { BrokerClock } from '../broker/protocol.ts';
import { systemClock } from '../broker/protocol.ts';
import type { QualifiedClockPort, QualifiedClockSample } from './qualified-clock.ts';
import { deadlineHolds, isQualifiedSample, samplesContinuous, utcUpper } from './qualified-clock.ts';

/**
 * MONDAY.md r4 §4.3.9 — broker-generation fencing and fail-closed replacement.
 *
 * `replicas: 1` + `Recreate` reduce rollout overlap; they are not a singleton
 * guarantee. The enforceable guarantee is:
 *
 * - an atomic PostgreSQL generation claim at boot (`broker_generation + 1`,
 *   fresh `boot_id`, predecessor fenced before service);
 * - a 2 s heartbeat matching generation AND boot identity AND `run_state =
 *   'running'`, returning the FULL row (`RETURNING *`) so a restrictive
 *   transition written by another broker is merged immediately;
 * - generation authority bounded by 6 s, anchored at the REQUEST's qualified
 *   clock sample — a delayed response never renews from its receipt time —
 *   plus a request-anchored boot-time cap of at most 5 900 ms;
 * - a conservative 7 s predecessor barrier on the suspend-aware boot clock,
 *   then a durable `fenced_through_generation` watermark advance;
 * - rejection of stale asynchronous completions: zero heartbeat rows means
 *   superseded, and the process fences itself irrevocably.
 */

/** r4 constants (§4.3.9). */
export const brokerHeartbeatMs = 2_000;
export const brokerLeaseTtlMs = 6_000;
export const brokerAuthGuardMs = 100;
export const predecessorBarrierMs = 7_000;
/** Request-anchored boot-time cap of at most 5 900 ms. */
export const brokerAuthBootCapMs = 5_900;

export const predecessorSql =
  'select broker_generation, boot_id from remote.v1_control_state where singleton_id = true';

/** A retry after a lost response reuses the same boot and generation. */
export const brokerClaimSql =
  'update remote.v1_control_state set ' +
  "broker_generation = broker_generation + (boot_id is distinct from $1)::int, " +
  'boot_id = $1, ' +
  "last_stop = case when last_stop->>'reason' = 'recovery' then null else last_stop end, " +
  'recovery_required = recovery_required and (killed or quarantined), ' +
  "run_state = 'running', " +
  'state_generation = state_generation + (boot_id is distinct from $1)::int, ' +
  'heartbeat_at = clock_timestamp(), ' +
  'updated_at = clock_timestamp() ' +
  'where singleton_id = true and (broker_generation = $2 or boot_id = $1) ' +
  'returning *';

/**
 * Proves the generation is still ours. Matches generation AND boot identity
 * AND `run_state = 'running'`, and returns the complete row so the caller
 * merges any newly discovered restrictive transition (§4.3.8 rule 3).
 */
const runningOwner = "where singleton_id = true and broker_generation = $1 and boot_id = $2 and run_state = 'running' ";
export const brokerHeartbeatSql =
  'update remote.v1_control_state set heartbeat_at = clock_timestamp() ' +
  runningOwner + 'returning *';
const resumeSql = 'select * from remote.v1_control_state ' + runningOwner + 'for share';

/**
 * Advances the durable fencing watermark after the predecessor barrier. Only a
 * confirmed update on the current generation, boot identity and run state
 * completes the barrier.
 */
export const brokerAdvanceWatermarkSql =
  'update remote.v1_control_state set ' +
  'fenced_through_generation = greatest(fenced_through_generation, $3 - 1), ' +
  // The predecessor has expired. Keep its targets for a second stop with revocation.
  "linked_keys = case when killed then linked_keys else '{}'::jsonb end, " +
  'updated_at = clock_timestamp() ' +
  'where singleton_id = true and broker_generation = $1 and boot_id = $2 and run_state = \'running\' ' +
  'returning *';

/** Last step of the drain: marks a clean stop so the next boot is `active`. */
export const brokerCleanStopSql =
  "update remote.v1_control_state set run_state = 'clean', updated_at = clock_timestamp() " +
  "where singleton_id = true and broker_generation = $1 and boot_id = $2 and run_state = 'running' " +
  'returning *';

/** Releases generation ownership without claiming a clean stop. */
export const brokerReleaseSql =
  'update remote.v1_control_state set heartbeat_at = null ' +
  'where singleton_id = true and broker_generation = $1 and boot_id = $2';

export interface ControlStateFullRow {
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
  readonly heartbeat_at?: unknown;
  readonly updated_at?: unknown;
}

export interface BrokerGenerationState {
  readonly confirmed: boolean;
  readonly brokerGeneration: number | null;
  readonly bootId: string | null;
  readonly runState: 'running' | 'clean' | null;
  /** Milliseconds since the generation was last confirmed; `Infinity` if never. */
  readonly confirmedAgeMs: number;
  readonly superseded: boolean;
  /** r4: `state_generation` of the last merged durable row. */
  readonly stateGeneration: number;
  /** r4: durable `fenced_through_generation` watermark of the last merged row. */
  readonly fencedThroughGeneration: number;
  /** r4: absolute end of the request-anchored generation-authority window. */
  readonly authorityExpiresAtMs: number | null;
  /** r4: boot-time cap paired with `authorityExpiresAtMs`. */
  readonly authorityBootDeadline: number | null;
  /** r4: `true` while the predecessor barrier has not completed. */
  readonly barrierPending: boolean;
  /** r4: the barrier completed and the watermark committed. */
  readonly barrierComplete: boolean;
  /** r4: `true` while a qualified clock sample is unavailable. */
  readonly clockUnqualified: boolean;
}

export interface BrokerClaim {
  readonly brokerGeneration: number;
  readonly bootId: string;
  readonly killed: boolean;
  readonly quarantined: boolean;
  readonly revokedNodeFingerprints: readonly string[];
  readonly stateGeneration: number;
  readonly fencedThroughGeneration: number;
}

export type BrokerGenerationOutcome =
  | { readonly kind: 'claimed'; readonly claim: BrokerClaim }
  /** PostgreSQL was unreachable: the broker serves the emergency plane only. */
  | { readonly kind: 'unavailable' };

type RenewalFailure = 'no-answer' | 'timeout' | 'clock';

export interface BrokerGenerationHooks {
  /** Called once when the generation cannot be confirmed any more (superseded). */
  readonly onSuperseded: () => void;
  /** Called once when the 6 s unconfirmed window elapses. */
  readonly onGenerationLost: (reason: RenewalFailure) => void;
  /**
   * Called once when the request-anchored authority window expires.
   * `hardExpiry` is true when the window was clamped to the v1 timebox
   * ceiling and the qualified UTC upper bound reached it: the trunk must
   * then take its single hard-expiry close path (notice, then 1008), not
   * the generation-unconfirmed close.
   */
  readonly onAuthorityExpired?: (info: { readonly hardExpiry: boolean; readonly reason: RenewalFailure }) => void;
  /** A held observation needs a locked row even if the original lease still holds. */
  readonly needsReconfirmation?: () => boolean;
  /** Only a locked read can reconfirm observations. Restored authority also updates status hints. */
  readonly onHeartbeatRow?: (row: ControlStateFullRow, reconfirmed: boolean, restored: boolean) => void;
  /** The predecessor barrier completed and the watermark committed. */
  readonly onBarrierComplete?: (fencedThroughGeneration: number) => void;
}

export interface BrokerGenerationOptions {
  readonly connectionString?: string;
  readonly pool?: BrokerGenerationPool;
  readonly clock?: BrokerClock;
  /** r4 §4.3.2: qualified suspend-aware clock. Without it authority cannot be installed. */
  readonly qualifiedClock?: QualifiedClockPort;
  readonly v1ExpiresAtMs?: number;
  readonly heartbeatMs?: number;
  readonly leaseTtlMs?: number;
  readonly barrierMs?: number;
  readonly log?: (message: string) => void;
  readonly hooks?: BrokerGenerationHooks;
}

export type BrokerGenerationPool = Pick<pg.Pool, 'query'> & {
  connect?: pg.Pool['connect'];
  end?(): Promise<void>;
  on?(event: 'error', listener: (error: Error) => void): unknown;
};

export type ClaimRow = ControlStateFullRow;

export interface BrokerGeneration {
  /**
   * Claims a new generation. Call it before accepting any `/trunk/v1`
   * handshake; an `unavailable` result must keep the trunk closed.
   */
  claim(): Promise<BrokerGenerationOutcome>;
  /** Adopt a committed label without changing authority or running heartbeat hooks. */
  adoptStateGeneration(generation: number): void;
  /** Starts the heartbeat, watchdog and predecessor barrier. Idempotent. */
  start(): void;
  /** `true` while mutate/acquire may be accepted (§4.3.7 `BASE`/`AUTHORITY`). */
  isConfirmed(): boolean;
  /**
   * r4: `true` while the request-anchored generation-authority window is
   * valid on both the UTC and the boot-time deadline.
   */
  authorityValid(): boolean;
  /** r4: `true` once the predecessor barrier completed and the watermark committed. */
  barrierComplete(): boolean;
  /**
   * r4: obtains a fresh qualified sample and reports whether it is continuous
   * with the previous one. `false` is clock uncertainty: fence the data plane.
   */
  checkClockContinuity(): boolean;
  state(): BrokerGenerationState;
  /** Marks a clean stop; `false` when the marker could not be written. */
  markCleanStop(): Promise<boolean>;
  /** Stops the timers without writing any marker. */
  stop(): void;
  close(): Promise<void>;
}

// From the previous request: 2 s + two 1.5 s attempts fit inside
// 5.9 s minus the two worst-case 250 ms UTC uncertainties.
const queryTimeoutMs = 1_500;
const heartbeatTimeout = new Error('heartbeat timeout');

function renewalFailure(error: unknown): RenewalFailure {
  // The transport timer, TCP and PostgreSQL's statement timeout can race.
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return error === heartbeatTimeout || code === 'ETIMEDOUT' || code === '57014' ? 'timeout' : 'no-answer';
}

/** One deadline covers checkout and execution. Only the winner can return a row. */
async function heartbeatQuery(pool: BrokerGenerationPool, clock: BrokerClock, generation: number, boot: string,
  resuming: () => boolean, accept: (row: ControlStateFullRow | undefined, locked: boolean) => void) {
  const elapsed = () => clock.monotonicMs?.() ?? performance.now();
  const deadline = elapsed() + queryTimeoutMs;
  let client: pg.PoolClient | undefined;
  let finished = false;
  let reusable = false;
  let cancel!: () => void;
  let onError!: (error: Error) => void;
  const failure = new Promise<never>((_, reject) => {
    onError = reject;
    cancel = clock.schedule(queryTimeoutMs, () => reject(heartbeatTimeout));
  });
  async function query() {
    // Production uses a single pg connection. Query-only test ports have
    // no client to release, but their answers have the same deadline.
    if (pool.connect) {
      const acquired = await pool.connect();
      if (finished || elapsed() >= deadline) {
        acquired.release(true);
        throw heartbeatTimeout;
      }
      client = acquired;
      client.once('error', onError);
    }
    return (client ?? pool).query<ControlStateFullRow>(brokerHeartbeatSql, [generation, boot]);
  }
  try {
    let result = await Promise.race([query(), failure]);
    // After a stalled event loop the socket can run before the overdue timer.
    if (elapsed() >= deadline) throw heartbeatTimeout;
    const reconfirming = result.rows.length > 0 && resuming();
    if (reconfirming && client) {
      // The UPDATE can have committed before a takeover or stop while its
      // reply was in transit. At reopening only, hold the current row through
      // synchronous acceptance. Closing this client releases the read lock.
      await Promise.race([client.query(`begin; set local idle_in_transaction_session_timeout = '${queryTimeoutMs}ms'`), failure]);
      if (elapsed() >= deadline) throw heartbeatTimeout;
      result = await Promise.race([client.query<ControlStateFullRow>(resumeSql, [generation, boot]), failure]);
      if (elapsed() >= deadline) throw heartbeatTimeout;
    } else reusable = true;
    accept(result.rows[0], reconfirming && !!client);
  } finally {
    finished = true;
    cancel();
    client?.removeListener('error', onError);
    client?.release(!reusable);
  }
}

function toNumber(value: number | string | null | undefined): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function createBrokerGeneration(options: BrokerGenerationOptions = {}): BrokerGeneration {
  const clock = options.clock ?? systemClock;
  const heartbeatMs = options.heartbeatMs ?? brokerHeartbeatMs;
  const leaseTtlMs = options.leaseTtlMs ?? brokerLeaseTtlMs;
  const barrierMs = options.barrierMs ?? predecessorBarrierMs;
  const qualifiedClock = options.qualifiedClock;
  const log = options.log ?? (() => {});
  const pool: BrokerGenerationPool = options.pool ?? new pg.Pool({
    ...(options.connectionString === undefined ? {} : { connectionString: options.connectionString }),
    max: 1,
    connectionTimeoutMillis: queryTimeoutMs,
    query_timeout: queryTimeoutMs,
    statement_timeout: queryTimeoutMs,
  });
  pool.on?.('error', () => log('Remote broker-generation pool error'));

  let brokerGeneration: number | null = null;
  let bootId: string | null = null;
  let predecessor: string | number | undefined;
  let confirmed = false;
  let superseded = false;
  let claimedAt = -1;
  let lastConfirmedAt = -1;
  let lostAnnounced = false;
  let authorityExpiredAnnounced = false;
  let stateGeneration = 0;
  let fencedThroughGeneration = 0;
  let authorityExpiresAtMs: number | null = null;
  let authorityBootDeadline: number | null = null;
  let barrierPending = false;
  let barrierDone = false;
  let barrierBootDeadline: number | null = null;
  let clockUnqualified = false;
  let lastFailure: RenewalFailure | undefined;
  // MINOR-6: once shutdown begins, completions landing late fence silently —
  // they must not fire the superseded hook during an orderly stop.
  let closeBegun = false;
  let verified: QualifiedClockSample | undefined;
  let lastSample: QualifiedClockSample | null = null;
  let lastMonotonicMs: number | undefined;
  let beatInFlight = false;
  let nextHeartbeatAt = 0;
  let cancelHeartbeat: (() => void) | undefined;
  let cancelWatchdog: (() => void) | undefined;
  let cancelBarrier: (() => void) | undefined;
  let started = false;
  let closed = false;

  /** A qualified sample before every database request; test mode falls back to the broker clock. */
  function qualifiedSample(): QualifiedClockSample | null {
    if (qualifiedClock === undefined) {
      const now = clock.now();
      return { bootTimeMs: now, utcMs: now, utcErrorBoundMs: 0 };
    }
    const sample = qualifiedClock.sample();
    if (sample !== null && !isQualifiedSample(sample)) return null;
    return sample;
  }

  function state(): BrokerGenerationState {
    const age = lastConfirmedAt < 0 ? Number.POSITIVE_INFINITY : Math.max(0, clock.now() - lastConfirmedAt);
    return Object.freeze({
      confirmed,
      brokerGeneration,
      bootId,
      runState: brokerGeneration === null ? null : 'running',
      confirmedAgeMs: age,
      superseded,
      stateGeneration,
      fencedThroughGeneration,
      authorityExpiresAtMs,
      authorityBootDeadline,
      barrierPending,
      barrierComplete: barrierDone,
      clockUnqualified,
    });
  }

  function fenceSelf(): void {
    if (superseded) return;
    superseded = true;
    confirmed = false;
    authorityExpiresAtMs = null;
    authorityBootDeadline = null;
    if (!closeBegun) options.hooks?.onSuperseded();
  }

  function mergeRow(row: ControlStateFullRow, reconfirmed = false, restored = false): void {
    if (row.state_generation !== undefined) stateGeneration = Math.max(stateGeneration, toNumber(row.state_generation));
    if (row.fenced_through_generation !== undefined) {
      fencedThroughGeneration = Math.max(fencedThroughGeneration, toNumber(row.fenced_through_generation));
    }
    options.hooks?.onHeartbeatRow?.(row, reconfirmed, restored);
  }

  /**
   * Installs the authority window anchored at the REQUEST sample, never at
   * response receipt. A response arriving after its own window cannot install
   * authority.
   */
  /** The request-anchored authority window end for one qualified sample. */
  function windowExpiresAt(requestSample: QualifiedClockSample): number {
    return Math.min(
      options.v1ExpiresAtMs ?? Number.POSITIVE_INFINITY,
      Math.floor(
        requestSample.utcMs - requestSample.utcErrorBoundMs + leaseTtlMs - brokerAuthGuardMs,
      ),
    );
  }

  function installAuthority(requestSample: QualifiedClockSample, receivedAtMs: number, row: ControlStateFullRow): boolean {
    if (qualifiedClock?.synchronized && !qualifiedClock.synchronized(requestSample, row.heartbeat_at)) {
      verified = undefined;
      clockUnqualified = true;
      lastFailure = 'clock';
      authorityExpiresAtMs = authorityBootDeadline = null;
      return false;
    }
    verified = requestSample;
    const expires = windowExpiresAt(requestSample);
    // m1-r2: the window must still hold under the request sample's UTC
    // upper bound at receipt — inside [expires-bound, expires) the deadline
    // may already have passed in true UTC, so authority cannot be installed
    // (and a clamped v1 window cannot be re-confirmed before v1ExpiresAtMs).
    if (receivedAtMs + requestSample.utcErrorBoundMs >= expires) return false;
    if (superseded || closed || brokerGeneration === null) return false;
    authorityExpiresAtMs = expires;
    authorityBootDeadline = requestSample.bootTimeMs + Math.min(brokerAuthBootCapMs, leaseTtlMs - brokerAuthGuardMs);
    return true;
  }

  async function beat(): Promise<void> {
    if (closed || brokerGeneration === null || bootId === null || superseded || beatInFlight) return;
    beatInFlight = true;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        nextHeartbeatAt = clock.now() + heartbeatMs;
        const requestSample = qualifiedSample();
        if (requestSample === null) {
          clockUnqualified = true;
          lastFailure = 'clock';
          confirmed = false;
          return;
        }
        clockUnqualified = false;
        let applying = false;
        try {
          await heartbeatQuery(pool, clock, brokerGeneration, bootId, () => {
            // A socket can beat an overdue watchdog. Retire expired grants first.
            checkAuthority();
            return !confirmed || authorityBootDeadline === null || clockUnqualified ||
              options.hooks?.needsReconfirmation?.() === true;
          }, (row, locked) => {
            applying = true;
            if (!row) return fenceSelf();
            // The extra read can itself straddle the previous window.
            if (locked) checkAuthority();
            const receivedAtMs = clock.now();
            const wasConfirmed = confirmed;
            // The row hook renews native links using the newly installed window.
            confirmed = installAuthority(requestSample, receivedAtMs, row);
            if (confirmed) {
              lastConfirmedAt = receivedAtMs;
              lastFailure = undefined;
            }
            mergeRow(row, confirmed && locked, confirmed && !wasConfirmed);
          });
          return;
        } catch (error) {
          if (applying) throw error; // Never retry a partially applied row.
          lastFailure = renewalFailure(error);
          // The previous authority still has its original deadlines while we retry.
          if (attempt === 0 && started && !closed) continue;
          confirmed = false;
          return;
        }
      }
    } catch {
      confirmed = false;
    } finally {
      beatInFlight = false;
      checkUnconfirmed();
    }
  }

  function checkUnconfirmed(): void {
    if (closed || brokerGeneration === null) return;
    if (superseded) return;
    if (confirmed) {
      lostAnnounced = false;
      authorityExpiredAnnounced = false;
      return;
    }
    const since = lastConfirmedAt >= 0 ? lastConfirmedAt : claimedAt;
    if (since < 0 || clock.now() - since < leaseTtlMs) return;
    if (lostAnnounced) return;
    lostAnnounced = true;
    authorityExpiresAtMs = null;
    authorityBootDeadline = null;
    options.hooks?.onGenerationLost(clockUnqualified ? 'clock' : lastFailure ?? 'timeout');
  }

  /** Authority-expiry watchdog: an expired window cannot be extended by a late heartbeat. */
  function checkAuthority(): void {
    if (closed || brokerGeneration === null || superseded) return;
    if (authorityExpiresAtMs === null || authorityBootDeadline === null) return;
    const sample = qualifiedSample();
    if (sample === null) {
      clockUnqualified = true;
      return;
    }
    clockUnqualified = false;
    if (deadlineHolds(sample, authorityBootDeadline, authorityExpiresAtMs)) return;
    if (authorityExpiredAnnounced) return;
    authorityExpiredAnnounced = true;
    const hardExpiry = (!qualifiedClock?.synchronized || (verified && samplesContinuous(verified, sample)) === true) &&
      options.v1ExpiresAtMs !== undefined &&
      authorityExpiresAtMs === options.v1ExpiresAtMs && utcUpper(sample) >= options.v1ExpiresAtMs;
    authorityExpiresAtMs = null;
    authorityBootDeadline = null;
    confirmed = false;
    options.hooks?.onAuthorityExpired?.({ hardExpiry, reason: hardExpiry ? 'clock' : lastFailure ?? 'timeout' });
    checkUnconfirmed();
  }

  /**
   * Predecessor barrier: wait `barrierMs` on the qualified suspend-aware boot
   * clock from receipt of the claim, then durably advance the watermark. If
   * qualification is lost mid-wait, restart the wait from a newly qualified
   * sample, remaining fenced throughout.
   */
  function runBarrier(): void {
    if (barrierDone || !barrierPending || brokerGeneration === null) return;
    const sample = qualifiedSample();
    if (sample === null) {
      clockUnqualified = true;
      // Remain fenced; the wait restarts from a newly qualified sample.
      barrierBootDeadline = null;
      return;
    }
    clockUnqualified = false;
    // Re-arm after a qualification loss: the wait restarts from this sample.
    barrierBootDeadline ??= sample.bootTimeMs + barrierMs;
    if (sample.bootTimeMs < barrierBootDeadline) return;
    // The conservative wait elapsed on the boot clock; commit the watermark.
    barrierPending = false;
    void pool.query<ControlStateFullRow>(brokerAdvanceWatermarkSql, [brokerGeneration, bootId, brokerGeneration])
      .then((result) => {
        if (result.rows.length === 0) {
          // Not on the current generation any more: the heartbeat watchdog fences us.
          return;
        }
        mergeRow(result.rows[0]);
        if (!barrierDone) {
          barrierDone = true;
          options.hooks?.onBarrierComplete?.(fencedThroughGeneration);
        }
      })
      .catch(() => {
        // The watermark commit failed: the barrier is NOT complete. Retry on
        // the next watchdog tick; the data plane stays closed meanwhile.
        barrierPending = true;
        barrierBootDeadline = null;
      });
  }

  return {
    adoptStateGeneration(generation) {
      if (Number.isSafeInteger(generation) && generation >= 0) stateGeneration = Math.max(stateGeneration, generation);
    },
    async claim() {
      bootId ??= randomBytes(16).toString('hex');
      nextHeartbeatAt = clock.now() + heartbeatMs;
      try {
        // Pin the predecessor before the first write. A lost acknowledgement
        // can be retried by this boot, but cannot displace a later claimant.
        predecessor ??= (await pool.query<ClaimRow>(predecessorSql)).rows[0]?.broker_generation;
        if (predecessor === undefined) return { kind: 'unavailable' };
        const requestSample = qualifiedSample();
        const result = await pool.query<ClaimRow>(brokerClaimSql, [bootId, predecessor]);
        const row = result.rows[0];
        if (!row) {
          const current = (await pool.query<ClaimRow>(predecessorSql)).rows[0];
          // The singleton may have returned between UPDATE and SELECT.
          // Only a different boot can permanently supersede this worker.
          if (current && current.boot_id !== bootId && Number(current.broker_generation) !== Number(predecessor)) fenceSelf();
          return { kind: 'unavailable' };
        }
        brokerGeneration = toNumber(row.broker_generation);
        confirmed = true;
        claimedAt = clock.now();
        lastConfirmedAt = claimedAt;
        stateGeneration = Math.max(stateGeneration, toNumber(row.state_generation));
        fencedThroughGeneration = toNumber(row.fenced_through_generation);
        if (requestSample !== null) {
          confirmed = installAuthority(requestSample, clock.now(), row);
          // MAJOR-8: the barrier is measured from RECEIPT of the successful
          // claim, on the qualified suspend-aware boot clock — never from the
          // request sample, which would subtract the whole claim round-trip
          // from the 7 s wait and admit overlapping predecessor authority.
          const receiptSample = qualifiedSample();
          if (receiptSample !== null) {
            barrierBootDeadline = receiptSample.bootTimeMs + barrierMs;
          } else {
            // Qualification lost mid-claim: stay fenced; the watchdog
            // restarts the wait from a newly qualified sample.
            barrierBootDeadline = null;
          }
        }
        mergeRow(row);
        // The data plane stays closed until the barrier completes.
        barrierPending = true;
        barrierDone = false;
        return {
          kind: 'claimed',
          claim: Object.freeze({
            brokerGeneration,
            bootId,
            killed: Boolean(row.killed),
            quarantined: Boolean(row.quarantined),
            revokedNodeFingerprints: Object.freeze([...(row.revoked_node_fingerprints ?? [])]),
            stateGeneration,
            fencedThroughGeneration,
          }),
        };
      } catch {
        confirmed = false;
        return { kind: 'unavailable' };
      }
    },

    start() {
      if (started || closed) return;
      started = true;
      const arm = () => {
        // Keep beats sequential without adding the last round trip to the pause.
        cancelHeartbeat = clock.schedule(Math.max(0, nextHeartbeatAt - clock.now()), () => {
          cancelHeartbeat = undefined;
          void beat().finally(() => {
            if (started && !closed && !superseded && brokerGeneration !== null) arm();
          });
        });
      };
      arm();
      const armWatchdog = () => {
        cancelWatchdog = clock.schedule(Math.max(50, Math.floor(leaseTtlMs / 4)), () => {
          cancelWatchdog = undefined;
          checkUnconfirmed();
          checkAuthority();
          runBarrier();
          if (started && !closed) armWatchdog();
        });
      };
      armWatchdog();
    },

    isConfirmed() {
      return confirmed && !superseded && brokerGeneration !== null;
    },

    authorityValid() {
      if (!this.isConfirmed()) return false;
      if (authorityExpiresAtMs === null || authorityBootDeadline === null) return false;
      const sample = qualifiedSample();
      if (sample === null) {
        clockUnqualified = true;
        return false;
      }
      clockUnqualified = false;
      if (qualifiedClock?.synchronized && (!verified || !samplesContinuous(verified, sample))) return false;
      return deadlineHolds(sample, authorityBootDeadline, authorityExpiresAtMs);
    },

    barrierComplete() {
      return barrierDone;
    },

    checkClockContinuity() {
      const sample = qualifiedSample();
      if (sample === null) {
        clockUnqualified = true;
        lastSample = null;
        return false;
      }
      clockUnqualified = false;
      const previous = lastSample;
      const previousMonotonicMs = lastMonotonicMs;
      lastMonotonicMs = clock.monotonicMs?.();
      lastSample = sample;
      if (qualifiedClock?.synchronized && (!verified || !samplesContinuous(verified, sample))) return false;
      if (previous === null) return true;
      const bootDelta = sample.bootTimeMs - previous.bootTimeMs;
      const utcDelta = sample.utcMs - previous.utcMs;
      const tolerance = previous.utcErrorBoundMs + sample.utcErrorBoundMs +
        bootDelta * 0.002 + 20;
      if (bootDelta < 0 || Math.abs(utcDelta - bootDelta) > tolerance) return false;
      // During suspend UTC and BOOTTIME can advance together. The Linux
      // monotonic clock pauses, unlike a slow DB or a stalled event loop.
      if (previousMonotonicMs !== undefined && lastMonotonicMs !== undefined &&
          bootDelta - (lastMonotonicMs - previousMonotonicMs) > tolerance) return false;
      return true;
    },

    state,

    async markCleanStop() {
      if (brokerGeneration === null || closed) return false;
      try {
        const result = await pool.query<{ broker_generation: number | string }>(
          brokerCleanStopSql, [brokerGeneration, bootId],
        );
        return result.rows.length > 0;
      } catch {
        return false;
      }
    },

    stop() {
      started = false;
      cancelHeartbeat?.();
      cancelHeartbeat = undefined;
      cancelWatchdog?.();
      cancelWatchdog = undefined;
      cancelBarrier?.();
      cancelBarrier = undefined;
    },

    async close() {
      // MINOR-6: an in-flight heartbeat landing after this marker sees zero
      // rows and fences — but must not fire the superseded hook on the way out.
      closeBegun = true;
      closed = true;
      this.stop();
      if (brokerGeneration !== null && !superseded) {
        // Give the generation up without pretending the stop was clean.
        await pool.query(brokerReleaseSql, [brokerGeneration, bootId]).catch(() => undefined);
      }
      await pool.end?.();
    },
  };
}

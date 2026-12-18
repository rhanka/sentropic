import pg from 'pg';

/**
 * Writes the missing outcome rows of a crashed or superseded broker
 * (MONDAY.md §4.3.5 / SAT-18).
 *
 * The restricted two-argument `SECURITY DEFINER` function validates the caller
 * against the current generation/boot row and inserts one `outcome =
 * 'uncertain'` row with `reason = 'reconciled-no-outcome'` for every intent
 * that has no outcome row and belongs to a strictly earlier fenced generation
 * (at or below the committed watermark). It inserts nothing else and updates
 * or deletes nothing, so a second run over the same intents inserts nothing:
 * the `unique (op_id, phase)` index makes reconciliation idempotent. There is
 * no age-based rule: the predecessor barrier guard lives inside the function.
 *
 * This module is audit-only by design: it never forwards, replays or re-sends a
 * mutating frame. A crashed operation stays unknown to the browser, and any new
 * attempt is a new user action under a new `opId`.
 */
/**
 * r4 M6: the frozen two-argument signature. The function validates the caller
 * against the current generation/boot row, obtains the fencing watermark from
 * that row and reconciles only strictly earlier fenced generations. There is no
 * age-based live-generation reconciliation.
 *
 * Passes serialize on the control row itself: the function reads it FOR UPDATE
 * and holds that row lock until the pass's transaction commits, so a concurrent
 * pass — or a concurrent generation claim, which updates that row — waits for
 * the running pass instead of racing it.
 */
export const reconcileSql = 'select audit.reconcile_unmatched_intents($1, $2)';

/** How often the boot claim is followed by a reconciliation pass. */
const defaultIntervalMs = 30_000;

const queryTimeoutMs = 5_000;

/**
 * A checked-out pool client. One pass holds it for its whole transaction, so
 * the statements of one pass can never interleave with another pass's on the
 * same connection. `release(error)` discards the client — the pool drops the
 * connection — instead of returning it to the pool.
 */
export interface ReconcilerClient {
  query(text: string, values?: unknown[]): Promise<pg.QueryResult>;
  release(error?: Error): void;
}

/**
 * M6: the reconciler requires a pool that checks out a dedicated client. A
 * query-only pool cannot guarantee transaction affinity — successive
 * `pool.query()` calls may run on different connections — so `connect()` is
 * mandatory and BEGIN, SET LOCAL statement_timeout, the pass and COMMIT always
 * run on one and the same connection.
 */
export type ReconcilerPool = {
  connect(): Promise<ReconcilerClient>;
  end?(): Promise<void>;
  on?(event: 'error', listener: (error: Error) => void): unknown;
};

export interface AuditReconcilerOptions {
  /**
   * DSN of the application role (`remote_app`): it holds EXECUTE on the
   * restricted function and nothing on `audit.events`. The reconciler never
   * puts it in an error message.
   */
  readonly connectionString?: string;
  readonly pool?: ReconcilerPool;
  /** Millisecond clock, for a caller that records when a pass ran. */
  readonly clock?: () => number;
  /** Never receives the error: only a fixed label, which carries no DSN. */
  readonly log?: (message: string) => void;
  /** Period of the reconciliation timer (default 30 000 ms). */
  readonly intervalMs?: number;
  /**
   * Server-side `statement_timeout` the pass sets on its own connection and
   * transaction BEFORE issuing the reconciliation query (default 5 000 ms).
   * A pass stalled past it is cancelled by the server (57014). The
   * function-level `SET statement_timeout` inside the SQL cannot bound the
   * already-running outer statement, so the caller sets it itself;
   * `lock_timeout` (set inside the function) still bounds only lock waits.
   */
  readonly statementTimeoutMs?: number;
}

/** The caller identity a reconciliation pass is attributed to (r4 M6). */
export interface ReconcilerCaller {
  readonly brokerGeneration: number;
  readonly bootId: string;
}

export interface AuditReconciler {
  /**
   * Runs one reconciliation pass for `(brokerGeneration, bootId)` and returns
   * the number of outcome rows the restricted function inserted. Never throws:
   * an unreachable database, a rejected caller, a lost lock wait, a statement
   * cancelled by the server-side statement timeout or a bad identity logs a
   * fixed label and returns `0`, and the fail-closed decisions stay the
   * caller's own. The next timer tick retries the pass. Single-flight (M8/M9):
   * only the identical in-flight caller identity is joined; a different one
   * waits and runs its own; an invalid one is rejected (`0`) without joining.
   */
  runOnce(brokerGeneration: number, bootId: string): Promise<number>;
  /**
   * Arms the reconciliation timer. The timer is `unref`'d, so it never keeps the
   * process alive on its own. A pass is skipped while the broker cannot name its
   * generation and boot identity: reconciliation for an unknown caller would be
   * meaningless (and the function would reject it anyway).
   */
  start(getCaller: () => ReconcilerCaller | undefined): void;
  /** Clears the timer. Idempotent. */
  stop(): void;
  /** Stops the timer and releases the pool. Idempotent. */
  close(): Promise<void>;
}

/**
 * The count of a `select` and nothing else.
 *
 * The function returns `integer` through a `RETURNS integer` scalar, so the
 * count may arrive as the first column of the first row under any column name
 * (the name of a scalar `select` is not stable in PostgreSQL). An empty result
 * means `0` rows inserted, never an error.
 */
function insertedCount(result: { readonly rows?: readonly unknown[] }): number {
  const row = result.rows?.[0];
  let value: unknown = row;
  if (row !== null && typeof row === 'object') {
    const columns = Object.values(row as Record<string, unknown>);
    value = columns.length > 0 ? columns[0] : undefined;
  }
  const count = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(count) || count < 0) return 0;
  return count;
}

/** The identity a pass accepts (r5 M9): a non-negative integer generation and a non-empty boot id. */
function isCallerIdentity(caller: ReconcilerCaller): boolean {
  return Number.isSafeInteger(caller.brokerGeneration) && caller.brokerGeneration >= 0 &&
    typeof caller.bootId === 'string' && caller.bootId.length > 0;
}

export function createAuditReconciler(options: AuditReconcilerOptions = {}): AuditReconciler {
  const log = options.log ?? (() => {});  const intervalMs = options.intervalMs ?? defaultIntervalMs;
  const statementTimeoutMs =
    Number.isSafeInteger(options.statementTimeoutMs) && (options.statementTimeoutMs as number) > 0
      ? (options.statementTimeoutMs as number)
      : queryTimeoutMs;
  const pool: ReconcilerPool = options.pool ?? new pg.Pool({
    ...(options.connectionString === undefined ? {} : { connectionString: options.connectionString }),
    max: 1,
    connectionTimeoutMillis: 2_000,
    // An idle backend disconnect emits 'error' on the pool; without a listener
    // Node treats it as an uncaught exception and exits.
    query_timeout: queryTimeoutMs,
    // Defense in depth on top of the per-pass `set local` below: the startup
    // packet already arms the server-side statement timeout on every pooled
    // connection before any query runs.
    statement_timeout: statementTimeoutMs,
  });
  // The pool error object is discarded: it can carry the DSN.
  pool.on?.('error', () => log('Remote audit reconciler pool error'));

  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  // One pass at a time (M8, enforced in launch() for every caller): a slow pass
  // must not overlap the next tick and double the load on a database that is
  // already struggling.
  let running: Promise<number> | undefined;
  let runningCaller: ReconcilerCaller | undefined;

  async function reconcile(caller: ReconcilerCaller): Promise<number> {
    if (!isCallerIdentity(caller)) return 0;
    // M6/B1: the pass checks out one dedicated client and runs its whole
    // transaction on it — BEGIN, SET LOCAL statement_timeout, the restricted
    // call and COMMIT can never land on different connections. Acquisition is
    // inside the protected block: a connect failure is handled like any other
    // pass failure (fixed label, answer 0, retried by the next tick), never an
    // unhandled rejection on the timer path. A server-side statement timeout
    // is set on that transaction BEFORE the reconciliation query is issued: a
    // stalled pass is cancelled by the server (57014), not by a client-side
    // timer. The value is an integer validated above, never a caller string.
    let client: ReconcilerClient | undefined;
    try {
      client = await pool.connect();
      await client.query('begin');
      await client.query(`set local statement_timeout = ${statementTimeoutMs}`);
      const result = await client.query(reconcileSql, [caller.brokerGeneration, caller.bootId]);
      await client.query('commit');
      return insertedCount(result ?? { rows: [] });
    } catch {
      // Audit-only and best-effort: a failed or rejected pass — a lock wait
      // that outlived lock_timeout (55P03), a statement cancelled by the
      // server-side statement timeout (57014), a rejected caller, an
      // unreachable database, a failed connection acquisition — is logged as
      // a fixed label (never the error itself, which can carry the DSN),
      // answers 0, and is retried by the next tick; nothing is forwarded,
      // replayed or un-fenced by it.
      try {
        await client?.query('rollback');
      } catch (rollbackError) {
        // M7: a client whose rollback cannot be confirmed may still hold an
        // open transaction and row locks. Discard it — release(error) makes
        // the pool drop the connection — instead of returning it to the pool.
        // The discard argument is normalized to an Error even when the
        // rollback failed with a non-Error rejection.
        client?.release(rollbackError instanceof Error ? rollbackError : new Error('rollback failed'));
        client = undefined;
      }
      log('Remote audit reconcile pass failed');
      return 0;
    } finally {
      client?.release();
    }
  }

  function launch(caller: ReconcilerCaller): Promise<number> {
    // M9: the identity is validated BEFORE joining — an invalid caller is
    // rejected (0) without joining; only the identical in-flight identity
    // coalesces (M8); a different one waits for the current pass.
    if (!isCallerIdentity(caller)) return Promise.resolve(0);
    if (running !== undefined && runningCaller?.brokerGeneration === caller.brokerGeneration &&
        runningCaller?.bootId === caller.bootId) return running;
    if (running !== undefined) return running.then(() => launch(caller));
    const pass = reconcile(caller);
    running = pass;
    runningCaller = caller;
    // Both handlers: the derived promise never rejects, so the cleanup itself
    // cannot become an unhandled rejection on the timer path.
    pass.then(
      () => { if (running === pass) { running = undefined; runningCaller = undefined; } },
      () => { if (running === pass) { running = undefined; runningCaller = undefined; } },
    );
    return pass;
  }

  function currentCaller(getCaller: () => ReconcilerCaller | undefined): ReconcilerCaller | undefined {
    try {
      const value = getCaller();
      if (value === undefined) return undefined;
      return isCallerIdentity(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }

  return {
    runOnce(brokerGeneration: number, bootId: string): Promise<number> {
      return launch({ brokerGeneration, bootId });
    },

    start(getCaller: () => ReconcilerCaller | undefined): void {
      if (timer || closed) return;
      timer = setInterval(() => {
        // Never a mutating frame: the pass only executes the restricted,
        // insert-only reconciliation function. Single-flight lives in
        // launch(): a tick joins only an in-flight pass of the same caller
        // identity (M9); a tick naming another caller waits for it.
        const caller = currentCaller(getCaller);
        if (caller === undefined) return;
        void launch(caller);
      }, intervalMs);
      // Reconciliation must not keep the process alive on its own.
      timer.unref();
    },

    stop(): void {
      if (!timer) return;
      clearInterval(timer);
      timer = undefined;
    },

    async close(): Promise<void> {
      closed = true;
      this.stop();
      await running?.catch(() => 0);
      try {
        await pool.end?.();
      } catch {
        // A pool that already failed to build or connect has nothing to end.
      }
    },
  };
}

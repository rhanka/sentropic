import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrokerAudit, sanitizeReceipt } from '../src/audit/broker.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';
import { AuditPgSink } from '../src/audit/pg-sink.ts';
import { createAuditReconciler, reconcileSql } from '../src/audit/reconciler.ts';
import type { ReconcilerClient, ReconcilerPool } from '../src/audit/reconciler.ts';

/**
 * SAT-18 at the unit level (MONDAY.md §4.3.5): a broker dies after the intent
 * commit and the workstation executed the bytes, before the outcome row.
 * Reconciliation appends exactly one `uncertain` / `reconciled-no-outcome`
 * outcome for that intent, inserts nothing on a second run, and replays zero
 * mutating frames — it only executes the restricted function.
 *
 * The pool is an in-memory fake that records every statement it is given, so
 * "the reconciler never does anything but reconcile" is an assertion, not a
 * claim.
 */

/**
 * Drops every already-cleared timer so a handle-count assertion sees only the
 * timers this test creates. `node:test` keeps its own cleared handles around,
 * and a counting test cannot tell them from the reconciler's.
 */
function resetActiveTimers(): void {
  const handles = (process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles?.() ?? [];
  for (const entry of handles) {
    const handle = entry as { hasRef?: () => boolean; close?: () => void; _onTimeout?: unknown };
    if (typeof handle.hasRef === 'function' && handle.hasRef() === false && handle._onTimeout === null) {
      handle.close?.();
    }
  }
}

/** One row of the fake audit trail. */
interface FakeRow {
  readonly event: string;
  readonly count: number;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly opId: string | null;
  readonly phase: string | null;
  readonly brokerGeneration: number | null;
  readonly bootId: string | null;
}

interface RecordedQuery {
  readonly text: string;
  readonly values: readonly unknown[];
}

/**
 * A pool double for the M6 contract: the reconciler always drives a dedicated
 * checked-out client, never `pool.query`. When `releases` is given it records
 * every `release()` argument — `undefined` means the client went back to the
 * pool, an error means the client was discarded.
 */
function clientPool(
  query: (text: string, values?: unknown[]) => Promise<unknown>,
  releases?: unknown[],
): ReconcilerPool {
  return {
    connect: async () => ({
      query,
      release: (error?: Error) => { releases?.push(error); },
    }),
  } as unknown as ReconcilerPool;
}

/**
 * An in-memory PostgreSQL stand-in with two tables: the audit trail and the
 * intents the restricted function sees. It implements the semantics the SQL
 * promises — insert-only, idempotent on `(op_id, phase)`, and only for an
 * intent that belongs to an earlier generation — so a replay proves the
 * reconciler's contract rather than the fake's convenience.
 */
class FakeAuditDatabase {
  readonly queries: RecordedQuery[] = [];
  readonly rows: FakeRow[] = [];
  /**
   * The singleton control row the restricted function validates against
   * (r4 barrier guard): caller generation/boot, run_state and the durable
   * fencing watermark.
   */
  control = {
    broker_generation: 8,
    boot_id: 'boot-b',
    run_state: 'running',
    fenced_through_generation: 7,
  };

  /** Commits an intent the way the write-ahead gate does. */
  commitIntent(input: {
    readonly event: string;
    readonly opId: string;
    readonly brokerGeneration: number;
    readonly bootId: string;
  }): void {
    this.rows.push({
      event: input.event,
      count: 1,
      payload: { opId: input.opId, phase: 'intent', brokerGeneration: String(input.brokerGeneration) },
      opId: input.opId,
      phase: 'intent',
      brokerGeneration: input.brokerGeneration,
      bootId: input.bootId,
    });
  }

  /**
   * The restricted function, r4 M6: the barrier guard first (caller must be the
   * current claimed generation and boot identity, run_state running, and the
   * watermark covering the own generation), then only strictly earlier fenced
   * generations are reconciled. No age rule exists any more.
   */
  reconcile(pCurrentGeneration: number, pBootId: string): number {
    const c = this.control;
    if (c.run_state !== 'running' || c.broker_generation !== pCurrentGeneration ||
        c.boot_id !== pBootId || c.fenced_through_generation < pCurrentGeneration - 1) {
      throw new Error('reconciliation caller rejected');
    }
    const orphans = this.rows.filter((row) =>
      row.phase === 'intent' &&
      row.opId !== null &&
      row.brokerGeneration !== null &&
      row.brokerGeneration < pCurrentGeneration &&
      row.brokerGeneration <= c.fenced_through_generation &&
      !this.rows.some((other) => other.opId === row.opId && other.phase === 'outcome'));
    let inserted = 0;
    for (const orphan of orphans) {
      // A second run finds the outcome row it just inserted and skips it.
      if (this.rows.some((row) => row.opId === orphan.opId && row.phase === 'outcome')) continue;
      this.rows.push({
        event: 'operation-outcome',
        count: 1,
        payload: {
          opId: orphan.opId,
          operation: orphan.event,
          outcome: 'uncertain',
          reason: 'reconciled-no-outcome',
          // §4.3.8 / MINOR-3: the shipped function renders the generation as a
          // canonical decimal string in the payload; the column stays bigint.
          brokerGeneration: String(orphan.brokerGeneration),
          bootId: orphan.bootId,
        },
        opId: orphan.opId,
        phase: 'outcome',
        brokerGeneration: orphan.brokerGeneration,
        bootId: orphan.bootId,
      });
      inserted += 1;
    }
    this.rows.sort((a, b) => 0);
    return inserted;
  }

  /** Every release() argument: `undefined` = back to the pool, error = discarded. */
  readonly releases: unknown[] = [];

  /**
   * The checked-out client a pass drives for its whole transaction (M6). All
   * statements it is given are recorded in order.
   */
  readonly client = {
    query: async (text: string, values?: unknown[]) => {
      this.queries.push({ text, values: values ?? [] });
      if (text === reconcileSql) {
        const generation = Number(values?.[0]);
        const bootId = String(values?.[1]);
        const inserted = this.reconcile(generation, bootId);
        return { rows: [{ reconcile_unmatched_intents: inserted }], rowCount: 1 };
      }
      // The pass's own transaction control: the server-side statement timeout
      // is set before the reconciliation query and the pass rolls back on
      // failure. None of it touches the trail.
      if (/^(?:begin|commit|rollback)$/iu.test(text) || /^set local statement_timeout = \d+$/iu.test(text)) {
        return { rows: [], rowCount: 0 };
      }
      // Anything else is a frame this module must never issue.
      throw new Error('unexpected statement: ' + text);
    },
    release: (error?: Error) => { this.releases.push(error); },
  } as unknown as ReconcilerClient;

  /** The pool double: it checks out the dedicated client (M6), nothing else. */
  readonly pool: ReconcilerPool = {
    connect: async () => this.client,
  };

  /** The rows that carry an outcome, which is what SAT-18 counts. */
  outcomes(opId: string): FakeRow[] {
    return this.rows.filter((row) => row.opId === opId && row.phase === 'outcome');
  }

  /**
   * Every statement the fake saw that was neither the reconciliation call nor
   * the pass's own transaction control (`begin` / `set local
   * statement_timeout` / `commit` / `rollback`).
   */
  nonReconcileQueries(): RecordedQuery[] {
    return this.queries.filter((query) =>
      query.text !== reconcileSql &&
      !/^(?:begin|commit|rollback)$/iu.test(query.text) &&
      !/^set local statement_timeout = \d+$/iu.test(query.text));
  }
}

test('should insert exactly one uncertain outcome for an intent of an earlier generation, and nothing on a second run (SAT-18)', async () => {
  const database = new FakeAuditDatabase();
  // The crashed broker committed the intent under generation 7. The operation
  // was forwarded and the workstation wrote the bytes: the broker died before
  // the outcome row, so the intent is orphaned by definition.
  const crashed = { event: 'term-in-intent', opId: 'op-crashed-1', brokerGeneration: 7, bootId: 'boot-a' };
  database.commitIntent(crashed);
  // A live intent of the current generation must not be touched.
  database.commitIntent({ event: 'term-in-intent', opId: 'op-live-2', brokerGeneration: 8, bootId: 'boot-b' });

  const reconciler = createAuditReconciler({ pool: database.pool, log: () => {} });
  const first = await reconciler.runOnce(8, 'boot-b');
  assert.equal(first, 1, 'one orphan intent means one reconciliation row');

  const outcomes = database.outcomes(crashed.opId);
  assert.equal(outcomes.length, 1, 'exactly one outcome row for the crashed opId');
  assert.equal(outcomes[0].event, 'operation-outcome');
  assert.deepEqual(outcomes[0].payload, {
    opId: crashed.opId,
    operation: crashed.event,
    outcome: 'uncertain',
    reason: 'reconciled-no-outcome',
    // MINOR-3: the SQL payload renders the generation as text, and the fake
    // mirrors the shipped function (`broker_generation::text`).
    brokerGeneration: String(crashed.brokerGeneration),
    bootId: crashed.bootId,
  });
  assert.equal(outcomes[0].bootId, crashed.bootId, 'the outcome names the broker that emitted the intent');
  assert.equal(outcomes[0].brokerGeneration, crashed.brokerGeneration);
  // The live intent of the current generation keeps no outcome: the broker may
  // still be waiting on it.
  assert.deepEqual(database.outcomes('op-live-2'), []);

  // Second run: the unique (op_id, phase) index turns the race into zero rows.
  const second = await reconciler.runOnce(8, 'boot-b');
  assert.equal(second, 0, 'a second reconciliation run inserts nothing');
  assert.equal(database.outcomes(crashed.opId).length, 1, 'and never duplicates the outcome');
  assert.equal(database.rows.length, 3, 'the trail holds the two intents and the one outcome');

  await reconciler.close();
});

test('should replay zero mutating frames: each pass is one transaction that sets the server-side statement timeout before the restricted call (SAT-18)', async () => {
  const database = new FakeAuditDatabase();
  database.control = { broker_generation: 4, boot_id: 'boot-a', run_state: 'running', fenced_through_generation: 3 };
  database.commitIntent({ event: 'term-in-intent', opId: 'op-1', brokerGeneration: 3, bootId: 'boot-a' });
  const reconciler = createAuditReconciler({ pool: database.pool, log: () => {} });
  await reconciler.runOnce(4, 'boot-a');
  await reconciler.runOnce(4, 'boot-a');

  const setLocal = 'set local statement_timeout = 5000';
  assert.deepEqual(database.queries.map((query) => query.text), [
    'begin', setLocal, reconcileSql, 'commit',
    'begin', setLocal, reconcileSql, 'commit',
  ], 'one transaction per pass: the server-side statement timeout is set BEFORE the reconciliation query');
  assert.deepEqual(database.nonReconcileQueries(), [],
    'no frame, no update, no delete, no retry inside a pass — only transaction control around the restricted call');
  for (const query of database.queries) {
    if (query.text === reconcileSql) {
      assert.deepEqual(query.values, [4, 'boot-a'], 'generation and boot are bound as parameters, never interpolated');
    }
  }
  await reconciler.close();
});

test('M2: a pass cancelled by the server statement timeout (57014) logs the fixed label and is retried on the next tick', async () => {
  const queries: RecordedQuery[] = [];
  const logs: string[] = [];
  let reconcileCalls = 0;
  const pool = clientPool(async (text: string, values?: unknown[]) => {
    queries.push({ text, values: values ?? [] });
    if (text === reconcileSql) {
      reconcileCalls += 1;
      if (reconcileCalls === 1) {
        // The server cancels a statement that outlives statement_timeout.
        const canceled = new Error('canceling statement due to statement timeout') as Error & { code: string };
        canceled.code = '57014';
        throw canceled;
      }
      return { rows: [{ reconcile_unmatched_intents: 0 }], rowCount: 1 };
    }
    if (/^(?:begin|commit|rollback)$/iu.test(text) || /^set local statement_timeout = \d+$/iu.test(text)) {
      return { rows: [], rowCount: 0 };
    }
    throw new Error('unexpected statement: ' + text);
  });
  const reconciler = createAuditReconciler({
    pool,
    log: (message) => logs.push(message),
    intervalMs: 20,
  });

  // The stalled pass: cancelled by the server, answered 0, logged as the fixed
  // label only — never the error, which can carry the DSN.
  assert.equal(await reconciler.runOnce(1, 'boot-a'), 0);
  assert.deepEqual(logs, ['Remote audit reconcile pass failed']);
  assert.deepEqual(queries.map((query) => query.text), [
    'begin', 'set local statement_timeout = 5000', reconcileSql, 'rollback',
  ], 'the timeout is set before the query and the failed pass rolls back');

  // The next tick retries the pass.
  reconciler.start(() => ({ brokerGeneration: 1, bootId: 'boot-a' }));
  await new Promise((resolve) => setTimeout(resolve, 90));
  reconciler.stop();
  assert.ok(reconcileCalls >= 2, `the timer tick retried the cancelled pass (${reconcileCalls} reconcile calls)`);
  assert.deepEqual(logs, ['Remote audit reconcile pass failed'], 'only the cancelled pass was logged');
  await reconciler.close();
});

test('B1: a connection failure logs the fixed label, never rejects (timer path included), and the next pass succeeds', async () => {
  const logs: string[] = [];
  const queries: string[] = [];
  const releases: unknown[] = [];
  let connectAttempts = 0;
  let connectFails = true;
  const pool = {
    connect: async () => {
      connectAttempts += 1;
      if (connectFails) throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
      return {
        query: async (text: string) => {
          queries.push(text);
          if (text === reconcileSql) return { rows: [{ reconcile_unmatched_intents: 3 }], rowCount: 1 };
          return { rows: [], rowCount: 0 };
        },
        release: (error?: Error) => { releases.push(error); },
      };
    },
  } as unknown as ReconcilerPool;
  const reconciler = createAuditReconciler({ pool, log: (message) => logs.push(message), intervalMs: 20 });

  // No rejection may escape to the process on the timer path.
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    reconciler.start(() => ({ brokerGeneration: 1, bootId: 'boot-a' }));
    await new Promise((resolve) => setTimeout(resolve, 75));
    reconciler.stop();
    assert.equal(unhandled.length, 0, 'no unhandled rejection escaped from the timer ticks');
    assert.ok(connectAttempts >= 2, `several ticks tried to connect (${connectAttempts} attempts)`);
    assert.ok(logs.length >= 2 && logs.every((message) => message === 'Remote audit reconcile pass failed'),
      'every failed acquisition logged the fixed label only, never the error');
    assert.equal(logs.length, connectAttempts, 'one log per failed connect, none escaped');

    // A manual pass while the pool still cannot connect: answers 0, never throws.
    assert.equal(await reconciler.runOnce(1, 'boot-a'), 0);
    assert.equal(logs.length, connectAttempts, 'the manual pass logged the fixed label too');
    assert.equal(unhandled.length, 0, 'still no unhandled rejection');

    // The next pass after the pool recovers succeeds, on one checked-out client.
    connectFails = false;
    assert.equal(await reconciler.runOnce(1, 'boot-a'), 3, 'the next pass succeeds once connect works');
    assert.deepEqual(queries, ['begin', 'set local statement_timeout = 5000', reconcileSql, 'commit'],
      'the whole pass ran on the dedicated client');
    assert.deepEqual(releases, [undefined], 'the healthy client went back to the pool');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await reconciler.close();
  }
});

test('M7: a rollback that fails discards the client with release(error) instead of returning it to the pool', async () => {
  const logs: string[] = [];
  const rollbackError = new Error('rollback failed: connection reset');
  const queries: string[] = [];
  const releases: unknown[] = [];
  const pool = clientPool(async (text: string) => {
    queries.push(text);
    if (text === reconcileSql) {
      const canceled = new Error('canceling statement due to statement timeout') as Error & { code: string };
      canceled.code = '57014';
      throw canceled;
    }
    if (text === 'rollback') throw rollbackError;
    return { rows: [], rowCount: 0 };
  }, releases);
  const reconciler = createAuditReconciler({ pool, log: (message) => logs.push(message) });

  assert.equal(await reconciler.runOnce(1, 'boot-a'), 0, 'the cancelled pass answers 0');
  assert.deepEqual(queries, ['begin', 'set local statement_timeout = 5000', reconcileSql, 'rollback']);
  assert.deepEqual(logs, ['Remote audit reconcile pass failed']);
  assert.equal(releases.length, 1, 'the client was released exactly once');
  assert.equal(releases[0], rollbackError,
    'release carried the rollback error: the pool drops the connection instead of pooling an unsafe client');
  await reconciler.close();

  // Control: when the rollback is confirmed, the client goes back to the pool plain.
  const okQueries: string[] = [];
  const okReleases: unknown[] = [];
  const okPool = clientPool(async (text: string) => {
    okQueries.push(text);
    if (text === reconcileSql) {
      const canceled = new Error('canceling statement due to statement timeout') as Error & { code: string };
      canceled.code = '57014';
      throw canceled;
    }
    return { rows: [], rowCount: 0 };
  }, okReleases);
  const okReconciler = createAuditReconciler({ pool: okPool, log: () => {} });
  assert.equal(await okReconciler.runOnce(1, 'boot-a'), 0);
  assert.deepEqual(okQueries, ['begin', 'set local statement_timeout = 5000', reconcileSql, 'rollback']);
  assert.deepEqual(okReleases, [undefined], 'a confirmed rollback returns the client to the pool');
  await okReconciler.close();
});

test('M7: a rollback failure releases an Error and the discarded client is never reused', async () => {
  // A pool with the real discard semantics: release() returns the connection to
  // the idle queue, release(error) destroys it — the next checkout proves which.
  const handouts: number[] = [];
  const releases: Array<Error | undefined> = [];
  const idle: number[] = [];
  let created = 0;
  const makeClient = (id: number) => ({
    id,
    query: async (text: string) => {
      if (text === reconcileSql) {
        if (id === 1) { const canceled = new Error('canceling statement due to statement timeout') as Error & { code: string }; canceled.code = '57014'; throw canceled; }
        return { rows: [{ reconcile_unmatched_intents: 5 }], rowCount: 1 };
      }
      if (text === 'rollback' && id === 1) throw 'connection terminated'; // not an Error
      return { rows: [], rowCount: 0 };
    },
    release: (error?: Error) => { releases.push(error); if (error === undefined) idle.push(id); },
  });
  const pool = { connect: async () => { const id = idle.pop() ?? ++created; handouts.push(id); return makeClient(id); } } as unknown as ReconcilerPool;
  const reconciler = createAuditReconciler({ pool, log: () => {} });

  assert.equal(await reconciler.runOnce(1, 'boot-a'), 0, 'the cancelled pass answers 0');
  assert.ok(releases[0] instanceof Error, 'release carried an Error although the rollback failed with a non-Error');
  assert.equal(await reconciler.runOnce(1, 'boot-a'), 5, 'the next pass succeeds');
  assert.deepEqual(handouts, [1, 2], 'the discarded client never returned: a new client was built');
  assert.equal(await reconciler.runOnce(1, 'boot-a'), 5);
  assert.deepEqual(handouts, [1, 2, 2], 'a healthy client is pooled and reused — the discard is targeted');
  await reconciler.close();
});

test('M8: concurrent manual and scheduled passes join one in-flight pass; the tracked promise is never overwritten', async () => {
  const queries: string[] = [];
  let begins = 0;
  let reconcileCalls = 0;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const pool = clientPool(async (text: string) => {
    queries.push(text);
    if (text === 'begin') begins += 1;
    if (text === reconcileSql) {
      reconcileCalls += 1;
      await gate; // hold the pass open until the test releases it
      return { rows: [{ reconcile_unmatched_intents: 7 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
  const reconciler = createAuditReconciler({ pool, log: () => {}, intervalMs: 15 });
  reconciler.start(() => ({ brokerGeneration: 1, bootId: 'boot-a' }));
  // Let a scheduled tick start the in-flight pass.
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(begins, 1, 'one scheduled pass is in flight');
  assert.equal(reconcileCalls, 1);

  // Concurrent manual passes join the in-flight pass instead of starting new ones.
  const manualA = reconciler.runOnce(1, 'boot-a');
  const manualB = reconciler.runOnce(1, 'boot-a');
  // More ticks fire while the pass is held open: none may start a second pass.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(begins, 1, 'no manual call or tick started a second pass while one is in flight');
  assert.equal(reconcileCalls, 1, 'the reconciliation statement ran exactly once');

  reconciler.stop();
  releaseGate();
  assert.equal(await manualA, 7, 'the first manual caller joined the in-flight pass');
  assert.equal(await manualB, 7, 'the second manual caller joined the same pass');
  await new Promise((resolve) => setImmediate(resolve));

  // Once the pass settles, a later pass runs normally.
  assert.equal(await reconciler.runOnce(1, 'boot-a'), 7);
  assert.equal(begins, 2, 'a pass after the in-flight one settled starts normally');
  assert.equal(reconcileCalls, 2, 'the reconciliation statement ran once per pass');
  await reconciler.close();
});

test('M9: launch validates the identity before joining: each caller receives only its own result, an invalid caller is rejected', async () => {
  let reconcileCalls = 0;
  let releaseGate!: () => void;
  let firstStarted!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const started = new Promise<void>((resolve) => { firstStarted = resolve; });
  // Each identity's pass answers its own marker count, so a caller attributed
  // another caller's pass fails the assertion.
  const pool = clientPool(async (text: string, values?: unknown[]) => {
    if (text === reconcileSql) {
      reconcileCalls += 1;
      if (reconcileCalls === 1) {
        firstStarted();
        await gate; // hold the first pass open until the test releases it
      }
      return { rows: [{ n: String(values?.[1]) === 'boot-a' ? 7 : 9 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
  const reconciler = createAuditReconciler({ pool, log: () => {} });

  const passA = reconciler.runOnce(1, 'boot-a'); // the in-flight pass
  await started;
  const passB = reconciler.runOnce(2, 'boot-b'); // different identity: waits
  const joinA = reconciler.runOnce(1, 'boot-a'); // identical identity: coalesces
  // Invalid identities are rejected WITHOUT joining: they answer 0 while A's
  // pass is still held on the gate — joining would have made them wait.
  assert.equal(await reconciler.runOnce(-1, 'boot-b'), 0, 'an invalid generation is rejected without joining');
  assert.equal(await reconciler.runOnce(1, ''), 0, 'an empty boot id is rejected without joining');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(reconcileCalls, 1, 'no other caller started or joined a pass while A is in flight');

  releaseGate();
  assert.equal(await passA, 7, 'caller A receives its own pass result');
  assert.equal(await joinA, 7, 'the identical identity coalesced into A\'s pass');
  assert.equal(await passB, 9, 'the different identity waited for A\'s pass, then ran its own');
  assert.equal(reconcileCalls, 2, 'exactly two passes ran: one per identity, serialized');
  await reconciler.close();
});

test('r4 M6: a stale caller, an uncovered watermark and an aged live intent are all left untouched', async () => {
  const database = new FakeAuditDatabase();
  // Current claimed generation 8, boot-b, watermark 7 (generation 7 fenced).
  database.commitIntent({ event: 'term-in-intent', opId: 'op-fenced-7', brokerGeneration: 7, bootId: 'boot-a' });
  database.commitIntent({ event: 'term-in-intent', opId: 'op-unfenced-6', brokerGeneration: 6, bootId: 'boot-a' });
  database.commitIntent({ event: 'term-in-intent', opId: 'op-live-8', brokerGeneration: 8, bootId: 'boot-b' });
  const reconciler = createAuditReconciler({ pool: database.pool, log: () => {} });

  // Stale caller: another generation, or the right generation with the wrong boot.
  assert.equal(await reconciler.runOnce(7, 'boot-b'), 0, 'a stale generation is rejected');
  assert.equal(await reconciler.runOnce(8, 'boot-x'), 0, 'a wrong boot identity is rejected');
  assert.deepEqual(database.outcomes('op-fenced-7'), [], 'a rejected caller reconciles nothing');

  // The watermark 7 covers every strictly earlier generation: both gen 7 and
  // gen 6 are reconciled; the current-generation intent is not.
  assert.equal(await reconciler.runOnce(8, 'boot-b'), 2, 'all fenced earlier generations are reconciled');
  assert.equal(database.outcomes('op-fenced-7').length, 1);
  assert.equal(database.outcomes('op-unfenced-6').length, 1);

  // No age rule: the live current-generation intent stays pending however old.
  assert.equal(await reconciler.runOnce(8, 'boot-b'), 0, 'idempotent second pass');
  assert.deepEqual(database.outcomes('op-live-8'), [], 'a current-generation intent is never reconciled, at any age');

  // The barrier guard: run_state not running or watermark behind own generation.
  database.control = { ...database.control, run_state: 'clean' };
  assert.equal(await reconciler.runOnce(8, 'boot-b'), 0, 'not running: rejected');
  database.control = { broker_generation: 9, boot_id: 'boot-b', run_state: 'running', fenced_through_generation: 7 };
  assert.equal(await reconciler.runOnce(9, 'boot-b'), 0, 'watermark 7 < 9 - 1: rejected before the barrier completes');
  await reconciler.close();
});

test('should swallow pool errors, invalid generations and readiness probes without throwing', async () => {
  const failing = createAuditReconciler({
    pool: clientPool(async () => { throw new Error('pg unreachable'); }),
    log: () => {},
  });
  // A database outage during reconciliation is best effort: the caller's
  // fail-closed decisions are its own, and this must not become another throw.
  assert.equal(await failing.runOnce(2, 'boot'), 0);
  assert.equal(await failing.runOnce(2, 'boot'), 0);
  // A generation the broker cannot name is not reconciled at all.
  assert.equal(await failing.runOnce(-1, 'boot'), 0);
  assert.equal(await failing.runOnce(1.5, 'boot'), 0);
  assert.equal(await failing.runOnce(Number.NaN, 'boot'), 0);
  await failing.close();

  // An empty result set, an unnamed scalar column and a text payload all read as
  // a count: the restricted function returns `integer`, whose column name is not
  // stable.
  for (const [rows, expected] of [
    [[{ any_name_at_all: 3 }], 3],
    [[1], 1],
    [[{ n: '2' }], 2],
    [[], 0],
  ] as const) {
    const reconciler = createAuditReconciler({
      pool: clientPool(async () => ({ rows, rowCount: rows.length })),
      log: () => {},
    });
    assert.equal(await reconciler.runOnce(1, 'boot'), expected);
    await reconciler.close();
  }
});

test('should arm and clear an unref\'d 30 s timer and skip a pass it cannot attribute', async () => {
  const queries: RecordedQuery[] = [];
  const pool = clientPool(async (text: string, values?: unknown[]) => {
    queries.push({ text, values: values ?? [] });
    return { rows: [{ reconcile_unmatched_intents: 0 }], rowCount: 1 };
  });
  const reconciler = createAuditReconciler({ pool, log: () => {} });

  const interval = setInterval(() => {}, 30_000);
  interval.unref();
  const unrefAt = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  clearInterval(interval);

  // The interval the reconciler arms is `unref`'d, so it never keeps the
  // process alive on its own: node stops counting it as a `Timeout` resource.
  // The counts are compared to each other and never to a fixed number, so the
  // test does not depend on which timers `node:test` itself holds.
  resetActiveTimers();
  reconciler.start(() => ({ brokerGeneration: 5, bootId: 'boot-5' }));
  const armedAt = process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
  assert.equal(armedAt, unrefAt,
    'the armed 30 s interval is unref\'d, exactly like a timer that cannot hold the loop open');
  assert.equal(process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length, unrefAt);
  // A stopped reconciler runs nothing.
  reconciler.stop();
  assert.equal(process.getActiveResourcesInfo().includes('Timeout'), false, 'stop clears the timer');
  reconciler.stop();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(queries, [], 'a stopped reconciler runs nothing');

  // A pass the timer cannot attribute is skipped: reconciliation for an unknown
  // generation would be meaningless, so no statement is issued.
  reconciler.start(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 25));
  reconciler.stop();
  assert.deepEqual(queries, [], 'an unknown generation is never reconciled');

  // A getter that throws is not a reason to take the process down.
  reconciler.start(() => { throw new Error('generation unavailable'); });
  await new Promise((resolve) => setTimeout(resolve, 25));
  reconciler.stop();
  assert.deepEqual(queries, [], 'a throwing getter is skipped, not propagated');

  // One manual pass still works after a stop: a transaction that sets the
  // server-side statement timeout before the one restricted call.
  assert.equal(await reconciler.runOnce(5, 'boot-5'), 0);
  assert.deepEqual(queries.map((query) => query.text), [
    'begin', 'set local statement_timeout = 5000', reconcileSql, 'commit',
  ]);
  await reconciler.close();
});

test('should round-trip brokerGeneration and bootId through sanitizeReceipt without leaking anything else', () => {
  const receipt = sanitizeReceipt('term-in-intent', 1, {
    opId: '7f9c2f5e-0b1f-4a1f-9f2e-0d1c2b3a4e5f',
    phase: 'intent',
    brokerGeneration: 4,
    bootId: '1a2b3c4d-0000-4000-8000-abcdefabcdef',
    sid: 'sid-1',
    byteCount: 12,
    // Fields no allowlist entry accepts: none of them may reach the receipt.
    dataB64: 'dGVybWluYWwgYnl0ZXM=',
    bootSecret: 'not-a-field',
  } as unknown as Parameters<typeof sanitizeReceipt>[2]);

  assert.equal(receipt.event, 'term-in-intent');
  assert.equal(receipt.count, 1);
  assert.equal(receipt.opId, '7f9c2f5e-0b1f-4a1f-9f2e-0d1c2b3a4e5f');
  assert.equal(receipt.phase, 'intent');
  assert.equal(receipt.brokerGeneration, '4', 'MINOR-3: the receipt carries the canonical decimal string');
  assert.equal(receipt.bootId, '1a2b3c4d-0000-4000-8000-abcdefabcdef');
  assert.equal(receipt.sid, 'sid-1');
  assert.equal(receipt.byteCount, 12);
  const stored = receipt as unknown as Record<string, unknown>;
  assert.equal(stored.dataB64, undefined, 'terminal bytes never reach the receipt');
  assert.equal(stored.bootSecret, undefined);
  assert.deepEqual(Object.keys(receipt).sort(),
    ['bootId', 'brokerGeneration', 'byteCount', 'count', 'event', 'opId', 'phase', 'sid']);
  assert.equal(Object.isFrozen(receipt), true, 'the receipt stays frozen');

  // Values of the wrong shape are dropped, never coerced: a generation is a
  // non-negative safe integer and a boot id is a bounded opaque token.
  for (const brokerGeneration of [-1, 1.5, Number.NaN, Number.MAX_VALUE]) {
    const dropped = sanitizeReceipt('clean-stop', 1, {
      brokerGeneration,
    } as Parameters<typeof sanitizeReceipt>[2]);
    assert.equal(dropped.brokerGeneration, undefined, 'dropped generation ' + String(brokerGeneration));
  }
  for (const bootId of ['', 'has space', 'a'.repeat(65), 'token=abc', 'postgres://user@host/db', 'line\nbreak']) {
    const dropped = sanitizeReceipt('clean-stop', 1, { bootId } as Parameters<typeof sanitizeReceipt>[2]);
    assert.equal(dropped.bootId, undefined, 'dropped boot id ' + JSON.stringify(bootId));
  }
});

test('should persist op_id, phase, broker_generation and boot_id as parameterized columns through the sink', async () => {
  const queries: RecordedQuery[] = [];
  const sink = new AuditPgSink<BrokerReceipt>({
    pool: {
      query: async (text: string, values?: unknown[]) => {
        queries.push({ text, values: values ?? [] });
        return { rows: [], rowCount: 1 };
      },
    } as unknown as ConstructorParameters<typeof AuditPgSink<BrokerReceipt>>[0]['pool'],
    log: () => {},
  });

  // A write-ahead receipt carries the four columns.
  const intent = sanitizeReceipt('term-in-intent', 1, {
    opId: 'op-1', phase: 'intent', brokerGeneration: 4, bootId: 'boot-a', sid: 'sid-1',
  });
  await sink.append(intent);
  const [insert] = queries;
  assert.match(insert.text, /^insert into audit\.events \(event, count, payload, op_id, phase, broker_generation, boot_id\) values \(\$1, \$2, \$3, \$4, \$5, \$6, \$7\)$/u);
  assert.deepEqual(insert.values, [
    'term-in-intent', 1, JSON.stringify(intent), 'op-1', 'intent', 4, 'boot-a',
  ]);
  // Still INSERT-only: no RETURNING and no transaction control.
  assert.doesNotMatch(insert.text, /returning/iu);
  assert.doesNotMatch(insert.text, /\b(?:begin|commit|rollback)\b/iu);

  // A pre-r3 receipt inserts NULLs and keeps its columns untouched.
  await sink.append({ event: 'browser-connected', count: 1 });
  assert.deepEqual(queries[1].values, [
    'browser-connected', 1, JSON.stringify({ event: 'browser-connected', count: 1 }), null, null, null, null,
  ]);
  await sink.close();
});

test('should keep the durable receipt path identical for the reconciliation events', async () => {
  const appended: BrokerReceipt[] = [];
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: {
      isReady: () => true,
      append: async (receipt) => { appended.push(receipt); },
    },
  });
  // The intent is committed, then the broker dies: only reconciliation writes.
  assert.equal(await audit.recordDurable('term-in-intent', {
    opId: 'op-9', phase: 'intent', brokerGeneration: 2, bootId: 'boot-a',
  }), true);
  audit.record('reconciled-no-outcome', 1, { opId: 'op-9', brokerGeneration: 2, bootId: 'boot-a', reason: 'reconciled-no-outcome' });
  await audit.flush();

  assert.deepEqual(appended.map((receipt) => receipt.event), ['term-in-intent', 'reconciled-no-outcome']);
  assert.equal(appended[0].phase, 'intent');
  assert.equal(appended[1].phase, undefined, 'a lifecycle event carries no write-ahead phase');
  assert.equal(appended[1].reason, 'reconciled-no-outcome');
  assert.equal(appended[1].opId, 'op-9');
});

test('MINOR-3: the app payload renders the generation as canonical decimal text, matching the SQL payload', async () => {
  // The SQL side builds the outcome payload with `broker_generation::text`
  // (deploy/sql/audit-schema.sql). The app side must produce the same shape, or
  // a reader of `audit.events` sees one field with two JSON types.
  const queries: RecordedQuery[] = [];
  const sink = new AuditPgSink<BrokerReceipt>({
    pool: {
      query: async (text: string, values?: unknown[]) => {
        queries.push({ text, values: values ?? [] });
        return { rows: [], rowCount: 0 };
      },
    } as unknown as ConstructorParameters<typeof AuditPgSink<BrokerReceipt>>[0]['pool'],
    log: () => {},
  });

  // The gate holds the generation as the internal numeric counter.
  const receipt = sanitizeReceipt('term-in-intent', 1, {
    opId: 'op-7', phase: 'intent', brokerGeneration: 7, bootId: 'boot-a',
  });
  assert.equal(receipt.brokerGeneration, '7', 'the receipt never carries a JSON number');

  await sink.append(receipt);
  const payload = JSON.parse(String(queries[0].values[2])) as Record<string, unknown>;
  assert.equal(payload.brokerGeneration, '7', 'the serialized payload carries text');
  assert.equal(typeof payload.brokerGeneration, 'string', 'never a JSON number');
  // The column keeps its bigint type: the text rendering is a payload rule, not
  // a schema change, so the bound parameter stays numeric.
  assert.equal(queries[0].values[5], 7);
  assert.equal(typeof queries[0].values[5], 'number');

  // A caller that already holds text is canonicalized, not double-wrapped: a
  // leading zero, a plus sign or an exponent is not the canonical decimal form.
  for (const [input, expected] of [
    ['12', '12'],
    ['0', '0'],
    ['007', '7'],
    [0, '0'],
    [12, '12'],
    ['+7', undefined],
    ['1e3', undefined],
    ['-1', undefined],
    ['', undefined],
    ['7.0', undefined],
  ] as const) {
    const value = sanitizeReceipt('clean-stop', 1, {
      brokerGeneration: input,
    } as Parameters<typeof sanitizeReceipt>[2]).brokerGeneration;
    assert.equal(value, expected, 'generation ' + JSON.stringify(input));
  }
  await sink.close();
});

import { sql } from 'drizzle-orm';
import type { SessionWorkspaceBinding } from '@sentropic/cluster-mesh';

import { logger } from '../../logger';
import type { db } from '../../db/client';
import { createDrizzleBindingStore, toBinding, type DrizzleBindingStoreHooks }
  from '../cluster-mesh/session-workspace';
import { compensateSessionTurnAdoption, compensationErrorCode, hasSameBindingIdentity, isOwnAttached }
  from './session-turn-adoption';

/** One marker per outstanding adoption, keyed by the exact binding identity it protects. */
const markerId = (binding: SessionWorkspaceBinding): string =>
  `session_turn_adoption:${binding.bindingId}:${binding.version}`;

/** Grace before the sweep may touch an adoption whose request is probably still serving it. */
export const SESSION_TURN_ADOPTION_GRACE_MS = 60_000;
/** Cap of the retry backoff: a persistently failing adoption is scheduled at most this late. */
export const SESSION_TURN_ADOPTION_MAX_BACKOFF_MS = 15 * 60_000;
/** Per-attempt backoff base: attempt `n` waits `base * 2 ** n`, capped by the ceiling above. */
export const SESSION_TURN_ADOPTION_RETRY_BASE_MS = 30_000;
/**
 * Cap of the backoff exponent and of the stored attempt counter. The ceiling above already binds
 * from the fifth attempt, so bounding the exponent changes no schedule: it only keeps `power(2, …)`
 * and `attempts + 1` inside what a row can hold, so a claim is computable for EVERY record however
 * often it has failed. Without it such a record throws on every sweep and stays due at the head.
 */
export const SESSION_TURN_ADOPTION_MAX_BACKOFF_EXPONENT = 20;
/** Records one sweep may attempt: the batch is a fairness window, never the whole backlog. */
export const SESSION_TURN_ADOPTION_BATCH = 32;

/**
 * The settlement state of one adoption, decided from ONE database snapshot: the binding row and
 * the marker for exactly that binding id and version are read by the same statement, so a
 * reconciliation that lands during the read cannot mix a pre-read binding with a post-delete
 * marker. Marker absence alone therefore never proves settlement: the attached binding with the
 * exact identity and version must be part of the same answer.
 */
export type SessionTurnAdoptionState = 'settled' | 'pending' | 'superseded';

/**
 * The outcome of settling an adoption. `stale_generation` and `superseded` are refusals that
 * leave the marker in place, so the adoption stays recoverable by the sweep.
 */
export type SessionTurnSettleOutcome = 'settled' | 'stale_generation' | 'superseded';

export interface SessionTurnSettleInput {
  readonly binding: SessionWorkspaceBinding;
  /** `true` when this request wrote the binding; a retained adoption owns no marker. */
  readonly transitioned: boolean;
  /** The final generation fence, evaluated inside the settlement transaction. */
  readonly fence: () => boolean;
}

/**
 * A settlement refusal raised INSIDE the transaction: returning the outcome would commit the marker
 * deletion the fence refused, so every refusal leaves through an error and rolls the write back.
 */
class SettlementRefusal extends Error {
  constructor(readonly outcome: Extract<SessionTurnSettleOutcome, 'stale_generation' | 'superseded'>) {
    super(outcome);
    this.name = 'SettlementRefusal';
  }
}

type SqlClient = Pick<typeof db, 'execute'>;
type RowBinding = Parameters<typeof toBinding>[0];

/** Raw SQL hands a timestamp column back in the driver's form; the domain row wants a date. */
const asDate = (value: Date | string): Date => (value instanceof Date ? value : new Date(value));

/** One binding row read through raw SQL, in the shape every helper here maps from. */
const toRawBinding = (row: RowBinding): SessionWorkspaceBinding => toBinding({
  ...row,
  createdAt: asDate(row.createdAt),
  detachedAt: row.detachedAt ? asDate(row.detachedAt) : null,
  endedAt: row.endedAt ? asDate(row.endedAt) : null,
  updatedAt: asDate(row.updatedAt),
});

/** The decision columns: the binding row plus whether its exact adoption is still pending. */
const DECISION_SQL = sql`SELECT b.binding_id AS "bindingId", b.session_id AS "sessionId",
    b.workspace_id AS "workspaceId", b.tenant_id AS "tenantId", b.principal_id AS "principalId",
    b.status, b.version, b.created_at AS "createdAt", b.updated_at AS "updatedAt",
    b.detached_at AS "detachedAt", b.ended_at AS "endedAt",
    EXISTS (SELECT 1 FROM control.session_turn_adoptions m
      WHERE m.binding_id = b.binding_id AND m.binding_version = b.version) AS pending
  FROM control.session_workspace_bindings b`;

const readDecision = async (
  client: SqlClient,
  sessionId: string,
  lockBinding = false,
): Promise<{ binding: SessionWorkspaceBinding; pending: boolean } | null> => {
  // The row lock is what makes an identity recheck binding: a detach or an end that commits under
  // it becomes this read's answer, and one that arrives later waits for the transaction it raced.
  const { rows } = await client.execute(lockBinding
    ? sql`${DECISION_SQL} WHERE b.session_id = ${sessionId} FOR UPDATE OF b`
    : sql`${DECISION_SQL} WHERE b.session_id = ${sessionId}`);
  const [row] = rows as unknown as Array<RowBinding & { pending: boolean }>;
  return row ? { binding: toRawBinding(row), pending: row.pending === true } : null;
};

/** One record of the sweep: the marker and, when the exact adoption still exists, its row. */
interface AdoptionRecord {
  readonly markerId: string;
  readonly sessionId: string;
  readonly attempts: number;
  readonly binding: RowBinding | null;
}

export const createSessionTurnAdoptionStore = (database: typeof db, hooks?: DrizzleBindingStoreHooks) => {
  const stateWith = async (client: SqlClient,
    expected: SessionWorkspaceBinding, lockBinding = false): Promise<SessionTurnAdoptionState> => {
    const decision = await readDecision(client, expected.sessionId, lockBinding);
    // The exact adoption, not just the row: a binding that moved workspace, tenant or principal is
    // somebody else's write, so this request must never read its own marker out of it.
    if (!decision || !isOwnAttached(decision.binding, expected)
      || !hasSameBindingIdentity(decision.binding, expected)) return 'superseded';
    return decision.pending ? 'pending' : 'settled';
  };

  /**
   * The binding the authorizer and the retained-lease path may act on: one statement answers the
   * attached row and the absence of a pending marker for exactly its version. Attached is part of
   * the answer, so this read cannot hand out a detached or ended row on the strength of the marker
   * alone, whatever the caller checks next.
   */
  const settledBinding = async (sessionId: string): Promise<SessionWorkspaceBinding | null> => {
    const decision = await readDecision(database, sessionId);
    return decision && !decision.pending && decision.binding.status === 'attached'
      ? decision.binding : null;
  };

  const record = async (tx: SqlClient, binding: SessionWorkspaceBinding): Promise<void> => {
    // Written in the binding transaction: the marker cannot exist without the write it protects,
    // and the grace period lets the live request settle it before the sweep may touch it.
    await tx.execute(sql`INSERT INTO control.session_turn_adoptions
      (marker_id, session_id, workspace_id, tenant_id, principal_id, binding_id, binding_version,
        next_attempt_at)
      VALUES (${markerId(binding)}, ${binding.sessionId}, ${binding.workspaceId}, ${binding.tenantId},
        ${binding.principalId}, ${binding.bindingId}, ${binding.version},
        now() + ${SESSION_TURN_ADOPTION_GRACE_MS} * interval '1 millisecond')
      ON CONFLICT (binding_id, binding_version) DO NOTHING`);
  };

  /**
   * Renewal guarded by settlement, in ONE statement: the version-bumping compare-and-set carries
   * the absence of a pending marker for exactly the version it moves, so a reconciliation that
   * completes during the renewal cannot hand authority on an unsettled adoption.
   */
  const compareAndSetSettled = async (
    current: SessionWorkspaceBinding,
    next: SessionWorkspaceBinding,
  ): Promise<SessionWorkspaceBinding | null> => {
    const { rows } = await database.execute(sql`UPDATE control.session_workspace_bindings b
      SET workspace_id = ${next.workspaceId}, tenant_id = ${next.tenantId},
        principal_id = ${next.principalId}, status = ${next.status}, version = ${next.version},
        updated_at = ${new Date(next.updatedAt)}, detached_at = ${next.detachedAt ? new Date(next.detachedAt) : null},
        ended_at = ${next.endedAt ? new Date(next.endedAt) : null}
      WHERE b.session_id = ${current.sessionId} AND b.binding_id = ${current.bindingId}
        AND b.tenant_id = ${current.tenantId} AND b.version = ${current.version}
        AND b.status = ${current.status} AND b.workspace_id = ${current.workspaceId}
        AND b.principal_id = ${current.principalId}
        AND NOT EXISTS (SELECT 1 FROM control.session_turn_adoptions m
          WHERE m.binding_id = b.binding_id AND m.binding_version = b.version)
      RETURNING b.binding_id AS "bindingId", b.session_id AS "sessionId",
        b.workspace_id AS "workspaceId", b.tenant_id AS "tenantId", b.principal_id AS "principalId",
        b.status, b.version, b.created_at AS "createdAt", b.updated_at AS "updatedAt",
        b.detached_at AS "detachedAt", b.ended_at AS "endedAt"`);
    const [row] = rows as unknown as Array<RowBinding>;
    return row ? toRawBinding(row) : null;
  };

  /**
   * Settle the adoption: idempotent, and recoverable on every refusal.
   *
   * The generation fence is sampled after the marker lock, again after the state read and again
   * after the marker delete, and every refusal is raised as an error so the transaction rolls back:
   * returning it would COMMIT the marker deletion, and a cutover that lands inside either await
   * would then destroy the recovery state of an attachment it refused. A settled adoption leaves
   * the exact attached binding behind, so a second call resolves to the same answer instead of
   * inferring success from an absent marker.
   */
  const settle = async (input: SessionTurnSettleInput): Promise<SessionTurnSettleOutcome> => {
    if (!input.fence()) return 'stale_generation';
    if (!input.transitioned) {
      return (await stateWith(database, input.binding)) === 'settled' ? 'settled' : 'superseded';
    }
    try {
      return await database.transaction(async tx => {
        // Marker first, then binding: settlement, retry and compensation all take these two locks
        // in this order, so no interleaving of them can deadlock.
        const { rows } = await tx.execute(sql`SELECT marker_id FROM control.session_turn_adoptions
          WHERE marker_id = ${markerId(input.binding)} FOR UPDATE`);
        // The fence is read again after the lock and before any write: a cutover that lands here
        // refuses the lease and keeps the marker, so the adoption stays recoverable.
        if (!input.fence()) throw new SettlementRefusal('stale_generation');
        // The identity recheck runs UNDER the binding row lock: the detach and end writers take that
        // same row through their version CAS, so whichever of them commits first is what this read
        // answers, and neither can slip between the recheck and the marker delete below.
        const state = await stateWith(tx, input.binding, true);
        // An absent marker proves nothing on its own: only the exact attached binding does.
        if (state === 'superseded') throw new SettlementRefusal('superseded');
        if (rows.length === 0) return state === 'settled' ? 'settled' : 'superseded';
        // The read is asynchronous too: a cutover that lands inside it must not be followed by the
        // delete this transaction is about to write.
        if (!input.fence()) throw new SettlementRefusal('stale_generation');
        await tx.execute(sql`DELETE FROM control.session_turn_adoptions
          WHERE marker_id = ${markerId(input.binding)}`);
        // Sampled once more AFTER the delete: only a rollback can undo it now, and a refusal must
        // roll it back rather than leave an attached binding with no recovery record.
        if (!input.fence()) throw new SettlementRefusal('stale_generation');
        return 'settled';
      });
    } catch (error) {
      if (error instanceof SettlementRefusal) return error.outcome;
      throw error;
    }
  };

  const release = (binding: SessionWorkspaceBinding, detached: SessionWorkspaceBinding): Promise<boolean> =>
    database.transaction(async tx => {
      // The marker is the arbiter: an absent marker means a settled adoption, which compensation
      // must not detach, so this call never infers cleanup from the binding alone.
      const { rows } = await tx.execute(sql`SELECT marker_id FROM control.session_turn_adoptions
        WHERE marker_id = ${markerId(binding)} FOR UPDATE`);
      if (rows.length === 0) return true;
      const bindings = createDrizzleBindingStore(tx, hooks);
      if (!await bindings.compareAndSet(binding, detached)) {
        const current = await bindings.findBySession(binding.sessionId);
        if (current?.status === 'attached' && hasSameBindingIdentity(current, binding)) return false;
      }
      // The exact adoption is detached, deleted or superseded according to the primary store.
      await tx.execute(sql`DELETE FROM control.session_turn_adoptions
        WHERE marker_id = ${markerId(binding)}`);
      return true;
    });

  /**
   * Claim one due record: the attempt is counted and its next attempt is scheduled before the work
   * starts, so a record that fails — or that faults the process — never holds the head of the
   * queue. The claim commits on its own, outside the compensation transaction. Both the exponent
   * and the counter are bounded inside the statement, so a record that failed a million times is
   * still claimable instead of throwing itself back to the head of every sweep.
   *
   * The schedule is part of the guard, not only the counter: at a saturated counter `LEAST` writes
   * `attempts` back unchanged, so two sweeps that read the same due record would both claim it and
   * both compensate it. A record another sweep rescheduled is no longer due, so only one claim wins.
   */
  const claim = async (record: AdoptionRecord, at: Date | undefined): Promise<boolean> => {
    const { rows } = await database.execute(sql`UPDATE control.session_turn_adoptions
      SET attempts = LEAST(attempts, ${SESSION_TURN_ADOPTION_MAX_BACKOFF_EXPONENT}) + 1,
        updated_at = now(),
        next_attempt_at = COALESCE(${at ?? null}::timestamptz, now())
          + LEAST(${SESSION_TURN_ADOPTION_MAX_BACKOFF_MS}::numeric,
            ${SESSION_TURN_ADOPTION_RETRY_BASE_MS}::numeric
              * power(2::numeric, LEAST(attempts, ${SESSION_TURN_ADOPTION_MAX_BACKOFF_EXPONENT})))
            * interval '1 millisecond'
      WHERE marker_id = ${record.markerId} AND attempts = ${record.attempts}
        AND next_attempt_at <= COALESCE(${at ?? null}::timestamptz, now())
      RETURNING marker_id`);
    return rows.length > 0;
  };

  const reconcileOne = async (record: AdoptionRecord, at: Date | undefined): Promise<void> => {
    // A record whose exact adoption is no longer attached is settled or superseded: it holds no
    // recovery state any more and is cleared without touching the binding.
    if (!record.binding || record.binding.status !== 'attached') {
      await database.execute(sql`DELETE FROM control.session_turn_adoptions
        WHERE marker_id = ${record.markerId}`);
      return;
    }
    if (!await claim(record, at)) return;
    await compensateSessionTurnAdoption(toRawBinding(record.binding), release);
  };

  const reconcile = async (sessionId?: string, at?: Date): Promise<void> => {
    // Fair scheduling: only due records are listed, the longest-waiting first, and every failed
    // attempt moves its record behind the ones it would otherwise starve.
    const { rows } = await database.execute(sql`SELECT m.marker_id, m.session_id, m.attempts,
        b.binding_id AS "bindingId", b.session_id AS "sessionId", b.workspace_id AS "workspaceId",
        b.tenant_id AS "tenantId", b.principal_id AS "principalId", b.status, b.version,
        b.created_at AS "createdAt", b.updated_at AS "updatedAt",
        b.detached_at AS "detachedAt", b.ended_at AS "endedAt"
      FROM control.session_turn_adoptions m
      LEFT JOIN control.session_workspace_bindings b
        ON b.session_id = m.session_id AND b.binding_id = m.binding_id
          AND b.version = m.binding_version
      WHERE m.next_attempt_at <= COALESCE(${at ?? null}::timestamptz, now())
        AND (${sessionId ?? null}::text IS NULL OR m.session_id = ${sessionId ?? null})
      ORDER BY m.next_attempt_at, m.attempts, m.marker_id
      LIMIT ${SESSION_TURN_ADOPTION_BATCH}`);
    for (const row of rows as unknown as Array<RowBinding & {
      marker_id: string; session_id: string; attempts: number;
    }>) {
      const record: AdoptionRecord = { attempts: row.attempts,
        binding: row.bindingId ? row : null, markerId: row.marker_id, sessionId: row.session_id };
      // Failure isolation: one unreadable, unclaimable or unreleasable record never aborts the
      // batch, and it never keeps its neighbours from being reconciled in the same sweep.
      try {
        await reconcileOne(record, at);
      } catch (error) {
        logger.warn({ errorCode: compensationErrorCode(error),
          markerId: record.markerId, sessionId: record.sessionId },
        'session_turn_adoption_reconcile_failed');
      }
    }
  };

  return { adoptionState: (expected: SessionWorkspaceBinding) => stateWith(database, expected),
    compareAndSetSettled, reconcile, record, release, settle, settledBinding };
};

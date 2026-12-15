import {
  sessionTurnJobId, sessionTurnPayloadDigest, verifySessionTurnAuthority,
  type SessionTurnAuthority, type SessionTurnReceipt, type SessionTurnSubmit,
} from '@sentropic/cluster-mesh';
import type { Pool } from 'pg';

interface SessionTurnDispatch {
  launch(turn: SessionTurnSubmit, receipt: SessionTurnReceipt, attempt: number, authority: SessionTurnAuthority): Promise<void>;
  // Retryable requires proof the old attempt did not dispatch and is fenced from ever dispatching.
  reconcile(receipt: SessionTurnReceipt, attempt: number): Promise<'accepted' | 'retryable' | 'unknown'>;
}

type ClaimResult =
  | { readonly status: 'claimed' | 'attached'; readonly receipt: SessionTurnReceipt }
  | { readonly status: 'conflict' };

export function createSessionTurnClaimer(db: Pick<Pool, 'query'>, dispatch: SessionTurnDispatch) {
  return async (turn: SessionTurnSubmit, authority: SessionTurnAuthority): Promise<ClaimResult> => {
    if (!verifySessionTurnAuthority(turn, authority)) throw new Error('session_turn_authority_refused');
    if (sessionTurnPayloadDigest(turn.task) !== turn.payloadDigest) throw new Error('session_turn_payload_mismatch');

    const id = sessionTurnJobId(authority.tenantId, turn);
    const receipt = { turnId: turn.turnId, streamRef: id };
    const markDispatched = (attempt: number) => db.query(
      `UPDATE job_queue SET status = 'turn_dispatched'
       WHERE id = $1 AND status = 'turn_dispatching' AND attempts = $2`, [id, attempt],
    );
    const launch = async (attempt: number) => {
      if (!verifySessionTurnAuthority(turn, authority)) throw new Error('session_turn_authority_refused');
      await dispatch.launch(turn, receipt, attempt, authority);
      await markDispatched(attempt);
    };

    // Keep uncertain dispatches outside the generic queue's pending and processing states.
    const inserted = await db.query(
      `INSERT INTO job_queue (id, type, workspace_id, status, data, attempts)
       VALUES ($1, 'session_turn', $2, 'turn_dispatching', $3, 1) ON CONFLICT (id) DO NOTHING`,
      [id, turn.workspaceId, JSON.stringify({
        sessionId: turn.sessionId, payloadDigest: turn.payloadDigest, streamRef: id, generationId: turn.generationId,
        // The wire turn id, so a resume reads the identifier the client submitted, not the job id.
        turnId: turn.turnId,
      })],
    );
    if (inserted.rowCount === 1) {
      await launch(1);
      return { status: 'claimed', receipt };
    }

    const { rows: [existing] } = await db.query<{
      status: string; attempts: number; payload_digest: string; stream_ref: string; generation_id: string | null;
    }>(
      `SELECT status, attempts, data::jsonb->>'payloadDigest' AS payload_digest, data::jsonb->>'streamRef' AS stream_ref,
              data::jsonb->>'generationId' AS generation_id
       FROM job_queue WHERE id = $1 AND type = 'session_turn' AND workspace_id = $2`, [id, turn.workspaceId],
    );
    if (!existing || existing.generation_id !== turn.generationId
      || existing.payload_digest !== turn.payloadDigest || existing.stream_ref !== receipt.streamRef) {
      return { status: 'conflict' };
    }
    if (existing.status === 'turn_dispatching') {
      const evidence = await dispatch.reconcile(receipt, existing.attempts);
      if (evidence === 'accepted') await markDispatched(existing.attempts);
      if (evidence === 'retryable') {
        const advanced = await db.query(
          `UPDATE job_queue SET attempts = attempts + 1
           WHERE id = $1 AND status = 'turn_dispatching' AND attempts = $2`, [id, existing.attempts],
        );
        if (advanced.rowCount === 1) await launch(existing.attempts + 1);
      }
    }
    return { status: 'attached', receipt };
  };
}
